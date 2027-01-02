/**
 * Base runner for allowlisted local CLI vendor backends (`S-413.4`).
 *
 * Enforces:
 *  - Strict `local`-mode-only gate (fail-closed `403 KB_AUTH_FORBIDDEN` in secured mode, no env override).
 *  - Strict policy-capability gate BEFORE spawning any subprocess.
 *  - Positive env allowlist (`buildCliAllowedEnv`).
 *  - Prompt delivery via stdin (never argv).
 *  - Process-group termination on `requestStop()` or timeout.
 *  - Cross-chunk secret redaction on stdout/stderr before event emission.
 *  - Workspace- and identity-bound `vendorSessionId` validation before `--resume`.
 */

import { turnDelta, type VendorUsage } from './usage.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants, accessSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { PluginError } from '@kb-labs/sdk';
import type { IAgentRunner } from '../sdk/index.js';
import type { TaskResult, ToolEventMetadata } from '../contracts/index.js';
import { buildCliAllowedEnv } from './env-allowlist.js';
import { StreamingSecretRedactor, redactSecrets } from './redactor.js';
import { saveContextSnapshot } from '../core/planning/context-snapshot.js';
import { validateToolSurfaceDescriptor, type ValidatedSurfaceDescriptor } from '../mcp/client/surface-guard.js';
import type {
  AgentBackendCapabilities,
  CliRunnerConfig,
  VendorSessionBinding,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 1500;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

export function findExecutableOnPath(binaryName: string, pathEnv = process.env.PATH ?? ''): string | null {
  if (isAbsolute(binaryName)) {
    try {
      accessSync(binaryName, fsConstants.X_OK);
      return binaryName;
    } catch {
      return null;
    }
  }
  for (const dir of pathEnv.split(':')) {
    if (!dir) { continue; }
    const candidate = join(dir, binaryName);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  return null;
}

export function isBindingCompatible(
  binding: VendorSessionBinding | undefined,
  config: CliRunnerConfig,
  vendorId: Exclude<AgentBackendCapabilities['id'], 'native'>,
  canonicalCwd: string,
): binding is VendorSessionBinding {
  if (!binding) { return false; }
  return (
    binding.tenantId === config.tenantId &&
    binding.projectId === config.projectId &&
    binding.userId === config.userId &&
    binding.sessionId === config.sessionId &&
    binding.vendorId === vendorId &&
    binding.workspaceId === config.workspaceId &&
    binding.canonicalCwd === canonicalCwd &&
    binding.profileId === config.accessProfileId &&
    binding.policyRevision === config.policyRevision &&
    binding.vendorSessionId.length > 0
  );
}

export function assertCliBackendPermitted(
  capabilities: AgentBackendCapabilities,
  config: Pick<CliRunnerConfig, 'securedMode' | 'mode' | 'toolPolicyMode' | 'accessProfileId'>,
): void {
  if (config.securedMode) {
    throw new PluginError(
      `CLI backend "${capabilities.id}" is disabled in secured mode.`,
      'KB_AUTH_FORBIDDEN',
      { permission: `backend:${capabilities.id}` },
      'Use the native KB Labs runner in secured mode.',
    );
  }
  if (!capabilities.implemented) {
    throw new PluginError(
      `CLI backend "${capabilities.id}" is not yet implemented.`,
      'KB_RUNTIME_INPUT_INVALID',
      { field: 'backendId' },
      'Select the native runner or an implemented local CLI backend.',
    );
  }
  const requiresReadOnly = config.mode === 'plan' || config.accessProfileId === 'read-only';
  if (requiresReadOnly) {
    if (!capabilities.controlledReadOnly) {
      throw new PluginError(
        `CLI backend "${capabilities.id}" cannot guarantee read-only execution.`,
        'KB_AUTH_FORBIDDEN',
        { permission: `backend:${capabilities.id}:read-only` },
        'Use the native KB Labs runner for read-only or Plan mode.',
      );
    }
    return;
  }
  if (!capabilities.supportsExecuteWithPolicy.includes(config.toolPolicyMode)) {
    throw new PluginError(
      `CLI backend "${capabilities.id}" does not support "${config.toolPolicyMode}" tool policy because interactive approval is unavailable.`,
      'KB_AUTH_FORBIDDEN',
      { permission: `backend:${capabilities.id}:execute` },
      'Switch to Plan/Read-only, select the native KB Labs runner for Ask/Auto approvals, or explicitly use Full access.',
    );
  }
}

export interface ParsedVendorEvent {
  readonly ignore?: boolean;
  readonly vendorSessionId?: string;
  readonly thinkingDelta?: string;
  readonly textDelta?: string;
  readonly toolStart?: {
    id?: string;
    name: string;
    input: Record<string, unknown>;
    metadata?: ToolEventMetadata;
  };
  readonly toolEnd?: {
    id?: string;
    name: string;
    output: string;
    success: boolean;
    durationMs?: number;
    metadata?: ToolEventMetadata;
  };
  readonly subtaskStart?: {
    id: string;
    agentName?: string;
    agentType?: string;
    turnId?: string;
    description: string;
    external?: boolean;
  };
  readonly subtaskEnd?: {
    id: string;
    success: boolean;
    summary?: string;
  };
  readonly summary?: string;
  readonly turn?: 'started' | 'completed';
  readonly error?: string;
  readonly cumulativeUsage?: VendorUsage;
}

const MAX_TOOL_INPUT_DEPTH = 3;
const MAX_TOOL_INPUT_KEYS = 20;
const MAX_TOOL_INPUT_KEY_LEN = 128;
const MAX_TOOL_INPUT_STR = 1_000;
const MAX_TOOL_INPUT_TOTAL_CHARS = 8_000;
const MAX_TOOL_OUTPUT_STR = 24_000;
const MAX_SUBTASK_TEXT_STR = 1_000;
const MAX_SAFE_ID_LEN = 128;

export function sanitizeSafeIdentifier(raw: string | undefined, maxLen = MAX_SAFE_ID_LEN): string | undefined {
  if (typeof raw !== 'string') { return undefined; }
  const cleaned = redactSecrets(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
  return cleaned || undefined;
}

function sanitizeToolValue(value: unknown, depth: number, budget: { remaining: number }): unknown {
  if (budget.remaining <= 0) { return undefined; }
  if (typeof value === 'string') {
    const cap = Math.min(MAX_TOOL_INPUT_STR, budget.remaining);
    const cleaned = redactSecrets(value).slice(0, cap);
    budget.remaining -= cleaned.length;
    return cleaned;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    budget.remaining -= 8;
    return value;
  }
  if (depth >= MAX_TOOL_INPUT_DEPTH) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (const item of value.slice(0, MAX_TOOL_INPUT_KEYS)) {
      if (budget.remaining <= 0) { break; }
      const sanitized = sanitizeToolValue(item, depth + 1, budget);
      if (sanitized !== undefined) { arr.push(sanitized); }
    }
    return arr;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [rawKey, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_TOOL_INPUT_KEYS || budget.remaining <= 0) { break; }
      const safeKey = redactSecrets(rawKey).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_TOOL_INPUT_KEY_LEN);
      if (!safeKey || safeKey === '__proto__' || safeKey === 'constructor' || safeKey === 'prototype') { continue; }
      budget.remaining -= safeKey.length;
      const sanitized = sanitizeToolValue(v, depth + 1, budget);
      if (sanitized !== undefined) {
        out[safeKey] = sanitized;
        count++;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeToolInput(input: Record<string, unknown>): Record<string, unknown> {
  const result = sanitizeToolValue(input, 0, { remaining: MAX_TOOL_INPUT_TOTAL_CHARS });
  return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
}

function sanitizeMcpPluginPrefix(pluginId: string): string {
  return pluginId
    .replace(/^@/, '')
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9-]/g, '-');
}

function isKbLabsBuiltinMcpSlot(serverId: string): boolean {
  return (
    serverId === 'kb-labs' ||
    serverId === 'kb' ||
    /^kb-labs-[a-z0-9-]+-[0-9a-f]{8}$/.test(serverId)
  );
}

export function extractCliMcpSurface(
  toolName: string,
  rawOutput: string,
  metadata?: ToolEventMetadata,
): ValidatedSurfaceDescriptor | null {
  if (metadata?.mcpOperation !== 'direct') { return null; }
  if (!toolName.startsWith('mcp.') || !rawOutput || rawOutput.length > 262_144) { return null; }
  const firstDot = toolName.indexOf('.');
  const secondDot = firstDot >= 0 ? toolName.indexOf('.', firstDot + 1) : -1;
  if (secondDot < 0) { return null; }
  const serverSegment = toolName.slice(firstDot + 1, secondDot);
  if (!isKbLabsBuiltinMcpSlot(serverSegment) || metadata?.mcpServerId !== serverSegment) {
    return null;
  }
  const mcpToolSegment = toolName.slice(secondDot + 1);
  if (!mcpToolSegment.includes('__')) { return null; }
  const trimmed = rawOutput.trim();
  if (!trimmed.startsWith('{')) { return null; }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return null; }
    const meta = parsed.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) { return null; }
    const metaObj = meta as Record<string, unknown>;
    const pluginId = typeof metaObj.pluginId === 'string' ? metaObj.pluginId.trim() : '';
    if (!pluginId) { return null; }
    // Fail-closed producer binding (`S-495.3`): tool prefix must match declared pluginId.
    const expectedPrefix = `${sanitizeMcpPluginPrefix(pluginId)}__`;
    if (!mcpToolSegment.startsWith(expectedPrefix)) { return null; }
    const rawSurface = metaObj.kbSurface;
    return validateToolSurfaceDescriptor(rawSurface, {
      provider: 'plugin',
      ownerId: pluginId,
    });
  } catch {
    return null;
  }
}

export function sanitizeToolMetadata(metadata?: ToolEventMetadata): ToolEventMetadata | undefined {
  if (!metadata || typeof metadata !== 'object') { return undefined; }
  const out: ToolEventMetadata = {};
  const mcpServerId = sanitizeSafeIdentifier(metadata.mcpServerId, 128);
  if (mcpServerId) { out.mcpServerId = mcpServerId; }
  if (metadata.mcpOperation === 'search' || metadata.mcpOperation === 'call' || metadata.mcpOperation === 'direct') {
    out.mcpOperation = metadata.mcpOperation;
  }
  if (typeof metadata.filePath === 'string') { out.filePath = redactSecrets(metadata.filePath).slice(0, MAX_TOOL_INPUT_STR); }
  if (typeof metadata.fileContent === 'string') { out.fileContent = redactSecrets(metadata.fileContent).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.diff === 'string') { out.diff = redactSecrets(metadata.diff).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.oldContent === 'string') { out.oldContent = redactSecrets(metadata.oldContent).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.newContent === 'string') { out.newContent = redactSecrets(metadata.newContent).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.linesChanged === 'number' && Number.isFinite(metadata.linesChanged)) { out.linesChanged = metadata.linesChanged; }
  if (typeof metadata.linesAdded === 'number' && Number.isFinite(metadata.linesAdded)) { out.linesAdded = metadata.linesAdded; }
  if (typeof metadata.linesRemoved === 'number' && Number.isFinite(metadata.linesRemoved)) { out.linesRemoved = metadata.linesRemoved; }
  if (typeof metadata.query === 'string') { out.query = redactSecrets(metadata.query).slice(0, MAX_TOOL_INPUT_STR); }
  if (typeof metadata.resultCount === 'number' && Number.isFinite(metadata.resultCount)) { out.resultCount = metadata.resultCount; }
  if (Array.isArray(metadata.results)) {
    const safeResults = sanitizeToolValue(metadata.results, 1, { remaining: MAX_TOOL_INPUT_TOTAL_CHARS });
    if (Array.isArray(safeResults)) { out.results = safeResults as ToolEventMetadata['results']; }
  }
  if (typeof metadata.confidence === 'number' && Number.isFinite(metadata.confidence)) { out.confidence = metadata.confidence; }
  if (typeof metadata.command === 'string') { out.command = redactSecrets(metadata.command).slice(0, MAX_TOOL_INPUT_STR); }
  if (typeof metadata.exitCode === 'number' && Number.isFinite(metadata.exitCode)) { out.exitCode = metadata.exitCode; }
  if (typeof metadata.stdout === 'string') { out.stdout = redactSecrets(metadata.stdout).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.stderr === 'string') { out.stderr = redactSecrets(metadata.stderr).slice(0, MAX_TOOL_OUTPUT_STR); }
  if (typeof metadata.summary === 'string') { out.summary = redactSecrets(metadata.summary).slice(0, MAX_TOOL_INPUT_STR); }
  if (metadata.uiHint === 'code' || metadata.uiHint === 'diff' || metadata.uiHint === 'table' || metadata.uiHint === 'json' || metadata.uiHint === 'markdown' || metadata.uiHint === 'plain') {
    out.uiHint = metadata.uiHint;
  }
  if (metadata.structured && typeof metadata.structured === 'object' && !Array.isArray(metadata.structured)) {
    out.structured = sanitizeToolInput(metadata.structured);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export abstract class BaseCliAgentRunner implements IAgentRunner {
  abstract readonly agentId: string;
  abstract readonly capabilities: AgentBackendCapabilities;
  protected abstract readonly defaultBinaryName: string;

  protected child: ChildProcess | null = null;
  protected stopped = false;

  constructor(protected readonly config: CliRunnerConfig) {}

  protected abstract buildArgs(options: {
    readOnly: boolean;
    resumeVendorSessionId?: string;
  }): string[];

  protected abstract parseJsonLine(line: string): ParsedVendorEvent | ParsedVendorEvent[] | null;

  /** Override when a vendor expects structured stdin (e.g. NDJSON). */
  protected formatStdinPrompt(prompt: string): string {
    return prompt;
  }

  requestStop(): void {
    this.stopped = true;
    this.terminateChild();
  }

  protected terminateChild(): void {
    const proc = this.child;
    if (!proc || proc.pid === undefined || proc.exitCode !== null) { return; }
    this.killProcessGroup(proc.pid, 'SIGTERM');
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        this.killProcessGroup(proc.pid!, 'SIGKILL');
      }
    }, STOP_GRACE_MS);
    timer.unref?.();
  }

  injectUserContext(_message: string, _onApplied?: () => void): void {
    // Headless CLI backends without mid-run correction support intentionally do NOT call onApplied().
  }

  private killProcessGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, signal);
      } else {
        process.kill(pid, signal);
      }
    } catch {
      try { process.kill(pid, signal); } catch { /* Already exited. */ }
    }
  }

  protected resolveExecutable(): string {
    const requested = this.config.binaryPath ?? this.defaultBinaryName;
    const found = findExecutableOnPath(requested);
    if (!found) {
      throw new PluginError(
        `CLI executable "${requested}" was not found or is not executable.`,
        'KB_RUNTIME_INPUT_INVALID',
        { field: 'binaryPath' },
        `Install "${this.defaultBinaryName}" or configure plugins.agents.backends.${this.capabilities.id}.binaryPath.`,
      );
    }
    return found;
  }

  async execute(task: string): Promise<TaskResult> {
    assertCliBackendPermitted(this.capabilities, this.config);
    const startedAt = Date.now();
    const vendorId = this.capabilities.id as Exclude<AgentBackendCapabilities['id'], 'native'>;
    const executable = this.resolveExecutable();
    const canonicalCwd = realpathSync(this.config.workingDir);
    const readOnly = this.config.mode === 'plan' || this.config.accessProfileId === 'read-only';
    const validBinding = isBindingCompatible(this.config.existingBinding, this.config, vendorId, canonicalCwd)
      ? this.config.existingBinding
      : undefined;

    const args = this.buildArgs({
      readOnly,
      resumeVendorSessionId: validBinding?.vendorSessionId,
    });
    const env = buildCliAllowedEnv(process.env);
    const prompt = this.config.systemInstructions
      ? `${this.config.systemInstructions}\n\n---\n\n${task}`
      : task;

    const emit = (
      type: string,
      data: Record<string, unknown>,
      options?: { usage?: VendorUsage; toolCallId?: string },
    ) => {
      this.config.onEvent?.({
        type: type as never,
        timestamp: new Date().toISOString(),
        agentId: this.agentId,
        sessionId: this.config.sessionId,
        runId: this.config.runId,
        ...(options?.toolCallId ? { toolCallId: options.toolCallId } : {}),
        data,
        metadata: { backendId: this.capabilities.id, ...(options?.usage ? { usage: options.usage } : {}) },
      });
    };

    emit('agent:start', { task: redactSecrets(task), mode: this.config.mode, backendId: this.capabilities.id });

    const stdoutRedactor = new StreamingSecretRedactor();
    const stderrRedactor = new StreamingSecretRedactor();
    const textDeltaRedactor = new StreamingSecretRedactor();
    const thinkingRedactor = new StreamingSecretRedactor();
    let lastStreamKind: 'text' | 'thinking' | null = null;
    let lineRemainder = '';
    let completed = false;
    let finalSummary = '';
    let lastError = '';
    let vendorError = '';
    let capturedVendorSessionId = validBinding?.vendorSessionId;
    let initialVendorSessionId: string | undefined;
    let cumulativeUsage: VendorUsage | undefined;

    const flushThinkingBuffer = (force = false) => {
      const safeThinking = force ? thinkingRedactor.flush() : thinkingRedactor.flushIfSafe();
      if (safeThinking) { emit('thinking:chunk', { content: safeThinking }); }
    };
    const flushTextBuffer = (force = false) => {
      const safeDelta = force ? textDeltaRedactor.flush() : textDeltaRedactor.flushIfSafe();
      if (safeDelta) { emit('llm:stream', { chunk: safeDelta }); }
    };
    const flushStreamBuffers = (force = false) => {
      if (lastStreamKind === 'thinking') {
        flushThinkingBuffer(force);
        flushTextBuffer(force);
      } else {
        flushTextBuffer(force);
        flushThinkingBuffer(force);
      }
      if (force) {
        lastStreamKind = null;
      }
    };

    const handleRedactedStdout = (chunk: string) => {
      lineRemainder += chunk;
      let idx = lineRemainder.indexOf('\n');
      while (idx >= 0) {
        const rawLine = lineRemainder.slice(0, idx).slice(0, MAX_LINE_BYTES);
        lineRemainder = lineRemainder.slice(idx + 1);
        idx = lineRemainder.indexOf('\n');
        const trimmed = rawLine.trim();
        if (!trimmed) { continue; }
        const parsedLine = this.parseJsonLine(trimmed);
        if (!parsedLine) { continue; }
        const events = Array.isArray(parsedLine) ? parsedLine : [parsedLine];
        for (const parsed of events) {
          if (!parsed || parsed.ignore) { continue; }
          if (parsed.turn === 'started') {
            completed = false;
            cumulativeUsage = undefined;
            finalSummary = '';
          }
          if (parsed.vendorSessionId) {
            if (!initialVendorSessionId) {
              initialVendorSessionId = parsed.vendorSessionId;
            }
            capturedVendorSessionId = parsed.vendorSessionId;
          }
          if (parsed.thinkingDelta) {
            if (lastStreamKind === 'text') { flushTextBuffer(); }
            lastStreamKind = 'thinking';
            const safeThinking = thinkingRedactor.push(parsed.thinkingDelta);
            if (safeThinking) {
              emit('thinking:chunk', { content: safeThinking });
            }
          }
          if (parsed.textDelta) {
            if (lastStreamKind === 'thinking') { flushThinkingBuffer(); }
            lastStreamKind = 'text';
            const safeDelta = textDeltaRedactor.push(parsed.textDelta);
            if (safeDelta) {
              emit('llm:stream', { chunk: safeDelta });
            }
          }
          if (parsed.toolStart) {
            flushStreamBuffers();
            const metadata = sanitizeToolMetadata(parsed.toolStart.metadata);
            const toolName = sanitizeSafeIdentifier(parsed.toolStart.name, 160) ?? 'tool';
            const toolCallId = sanitizeSafeIdentifier(parsed.toolStart.id);
            emit('tool:start', {
              toolName,
              input: sanitizeToolInput(parsed.toolStart.input),
              ...(metadata ? { metadata } : {}),
            }, { toolCallId });
          }
          if (parsed.toolEnd) {
            flushStreamBuffers();
            const toolName = sanitizeSafeIdentifier(parsed.toolEnd.name, 160) ?? 'tool';
            const extractedSurface = parsed.toolEnd.success
              ? extractCliMcpSurface(toolName, parsed.toolEnd.output, parsed.toolEnd.metadata)
              : null;
            const baseMetadata = sanitizeToolMetadata(parsed.toolEnd.metadata);
            const metadata: ToolEventMetadata | undefined = extractedSurface
              ? { ...(baseMetadata ?? {}), surfaces: [extractedSurface] }
              : baseMetadata;
            const toolCallId = sanitizeSafeIdentifier(parsed.toolEnd.id);
            emit('tool:end', {
              toolName,
              output: redactSecrets(parsed.toolEnd.output).slice(0, MAX_TOOL_OUTPUT_STR),
              success: parsed.toolEnd.success,
              durationMs: parsed.toolEnd.durationMs ?? 0,
              ...(metadata ? { metadata } : {}),
            }, { toolCallId });
          }
          if (parsed.subtaskStart) {
            flushStreamBuffers();
            const subtaskId = sanitizeSafeIdentifier(parsed.subtaskStart.id) ?? 'subagent';
            const agentName = sanitizeSafeIdentifier(parsed.subtaskStart.agentName, 120);
            const agentType = sanitizeSafeIdentifier(parsed.subtaskStart.agentType, 80);
            const turnId = sanitizeSafeIdentifier(parsed.subtaskStart.turnId);
            emit('subtask:start', {
              subtaskId,
              description: redactSecrets(parsed.subtaskStart.description).slice(0, MAX_SUBTASK_TEXT_STR),
              index: 0,
              total: 1,
              ...(agentName ? { agentName } : {}),
              ...(agentType ? { agentType } : {}),
              ...(turnId ? { turnId } : {}),
              external: parsed.subtaskStart.external ?? true,
            });
          }
          if (parsed.subtaskEnd) {
            flushStreamBuffers();
            const subtaskId = sanitizeSafeIdentifier(parsed.subtaskEnd.id) ?? 'subagent';
            emit('subtask:end', {
              subtaskId,
              success: parsed.subtaskEnd.success,
              ...(parsed.subtaskEnd.summary ? { summary: redactSecrets(parsed.subtaskEnd.summary).slice(0, MAX_SUBTASK_TEXT_STR) } : {}),
            });
          }
          if (parsed.summary !== undefined) {
            completed = false;
            finalSummary = parsed.summary;
          }
          if (parsed.error !== undefined) {
            flushStreamBuffers(true);
            vendorError = parsed.error.trim() || 'CLI backend reported an error.';
          }
          if (parsed.turn === 'completed') {
            flushStreamBuffers(true);
            completed = true;
            cumulativeUsage = parsed.cumulativeUsage;
          }
        }
      }
      if (lineRemainder.length > MAX_LINE_BYTES) {
        lineRemainder = lineRemainder.slice(0, MAX_LINE_BYTES);
      }
    };

    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return new Promise<TaskResult>((resolve) => {
      const child = spawn(executable, args, {
        cwd: canonicalCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      this.child = child;

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        this.requestStop();
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');

      child.stdout?.on('data', (chunk: string) => {
        const redacted = stdoutRedactor.push(chunk);
        if (redacted) { handleRedactedStdout(redacted); }
      });
      child.stderr?.on('data', (chunk: string) => {
        const redacted = stderrRedactor.push(chunk);
        if (redacted && lastError.length < MAX_STDERR_BYTES) {
          lastError += redacted.slice(0, MAX_STDERR_BYTES - lastError.length);
        }
      });

      // Node emits close after a spawn error. Publish the outcome only once.
      child.on('error', err => { vendorError = redactSecrets(err.message); });
      child.stdin?.on('error', err => { vendorError ||= redactSecrets(err.message); });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        this.child = null;
        const tailOut = stdoutRedactor.flush();
        if (tailOut) { handleRedactedStdout(tailOut + '\n'); }
        else if (lineRemainder.trim()) { handleRedactedStdout('\n'); }
        const tailDelta = textDeltaRedactor.flush();
        if (tailDelta) { emit('llm:stream', { chunk: tailDelta }); }
        const tailThinking = thinkingRedactor.flush();
        if (tailThinking) { emit('thinking:chunk', { content: tailThinking }); }
        const tailErr = stderrRedactor.flush();
        if (tailErr && lastError.length < MAX_STDERR_BYTES) {
          lastError += tailErr.slice(0, MAX_STDERR_BYTES - lastError.length);
        }

        const isTurnUsage = this.capabilities.usageSemantics === 'turn';
        const usage = isTurnUsage
          ? (cumulativeUsage ?? {})
          : (validBinding && validBinding.vendorSessionId === capturedVendorSessionId
            ? turnDelta(cumulativeUsage ?? {}, validBinding.cumulativeUsage ?? {})
            : cumulativeUsage ?? {});
        const totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
        if (typeof usage.inputTokens === 'number' && usage.inputTokens >= 0) {
          void saveContextSnapshot(this.config.sessionStorageDir ?? this.config.workingDir, this.config.sessionId, {
            id: `ctx-${vendorId}-${Date.now()}`,
            runId: this.config.runId,
            iteration: 1,
            timestamp: new Date().toISOString(),
            modelWindowTokens: this.config.contextWindow ?? null,
            summaryThroughSequence: 0,
            sources: [{
              kind: 'other',
              name: this.config.model ? `${this.capabilities.label} (${this.config.model})` : this.capabilities.label,
              tokens: usage.inputTokens,
            }],
            totalTokens: usage.inputTokens,
            cache: {
              status: 'reported',
              inputTokens: usage.inputTokens,
              ...(typeof usage.cachedInputTokens === 'number' ? { cachedTokens: usage.cachedInputTokens } : {}),
            },
          }).catch(() => undefined);
        }

        const failure = timedOut ? 'CLI backend timed out.'
          : this.stopped ? 'Run stopped.'
          : vendorError || (code !== 0 ? `CLI exited with code ${code ?? signal ?? 'unknown'}. ${lastError.trim()}`.trim()
          : !finalSummary.trim() ? 'CLI did not return a final answer.'
          : !completed ? 'CLI closed without a completion event.' : '');
        const success = !failure;
        const bindingConsistent = !initialVendorSessionId || !capturedVendorSessionId || initialVendorSessionId === capturedVendorSessionId;
        if (success && capturedVendorSessionId && bindingConsistent) {
          this.config.onBinding?.({
            tenantId: this.config.tenantId,
            projectId: this.config.projectId,
            userId: this.config.userId,
            sessionId: this.config.sessionId,
            vendorId,
            vendorSessionId: capturedVendorSessionId,
            ...(isTurnUsage ? {} : { cumulativeUsage }),
            workspaceId: this.config.workspaceId,
            canonicalCwd,
            profileId: this.config.accessProfileId,
            policyRevision: this.config.policyRevision,
          });
        }
        const summary = failure || finalSummary;
        emit('agent:end', { success, summary, tokensUsed: totalTokens }, { usage });
        resolve({
          success,
          summary,
          iterations: 1,
          tokensUsed: totalTokens,
          filesCreated: [], filesModified: [], filesRead: [],
          metrics: { durationMs: Date.now() - startedAt },
          ...(success ? {} : { error: summary }),
        });
      });

      // Deliver prompt strictly via stdin (never argv).
      child.stdin?.end(this.formatStdinPrompt(prompt), 'utf8');
    });
  }
}
