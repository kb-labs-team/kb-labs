/**
 * Antigravity (AGY) CLI local backend runner (`S-492.13`).
 *
 * Uses `agy --output-format stream-json --input-format stream-json` with:
 *  - single NDJSON prompt record delivered strictly via stdin
 *  - full vendor model IDs preserved verbatim (no effort suffix guessing)
 *  - curated fallback catalog refreshed only during explicit `verify` (never on GET discovery)
 *  - `controlledReadOnly: false` and `supportsExecuteWithPolicy: ['full']` until
 *    sandboxed read-only & interactive approval bridges are proven live.
 */

import type { ToolEventMetadata } from '../contracts/index.js';
import { BaseCliAgentRunner, type ParsedVendorEvent } from './base-cli-runner.js';
import { vendorUsage } from './usage.js';
import type { AgentBackendCapabilities, BackendModelOption } from './types.js';

export const AGY_BACKEND_CAPABILITIES: AgentBackendCapabilities = Object.freeze({
  schemaVersion: 1,
  id: 'agy',
  label: 'Antigravity (AGY)',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  streaming: true,
  controlledReadOnly: false,
  supportsInteractiveApproval: false,
  supportsMidRunCorrection: false,
  supportsMcpInjection: false,
  supportsResume: true,
  supportsTierRouting: false,
  supportsAutoEscalation: false,
  supportsResponseMode: false,
  supportsCompaction: false,
  supportsModelSelection: true,
  supportsEffortSelection: false,
  usageSemantics: 'turn',
  supportsExecuteWithPolicy: Object.freeze(['full'] as const),
});

export const AGY_CURATED_MODELS: readonly BackendModelOption[] = Object.freeze([
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
]);

export interface AgyModelCatalogCacheEntry {
  readonly models: readonly BackendModelOption[];
  readonly source: 'live';
  readonly fetchedAt: string;
  readonly stale: boolean;
}

const AGY_CATALOG_TTL_MS = 30 * 60 * 1000;
const agyModelCache = new Map<string, { entry: AgyModelCatalogCacheEntry; expiresAt: number }>();

export function agyCatalogCacheKey(executable: string, policyRevision: number): string {
  return `agy:${executable}:${policyRevision}`;
}

export function getCachedAgyModels(
  executable: string,
  policyRevision: number,
  now = Date.now(),
): { models: readonly BackendModelOption[]; source: 'curated' | 'live'; fetchedAt?: string; stale: boolean } {
  const cached = agyModelCache.get(agyCatalogCacheKey(executable, policyRevision));
  if (!cached) {
    return { models: AGY_CURATED_MODELS, source: 'curated', stale: false };
  }
  return {
    ...cached.entry,
    stale: now >= cached.expiresAt,
  };
}

export function storeCachedAgyModels(
  executable: string,
  policyRevision: number,
  models: readonly BackendModelOption[],
  now = Date.now(),
): AgyModelCatalogCacheEntry {
  const entry: AgyModelCatalogCacheEntry = {
    models,
    source: 'live',
    fetchedAt: new Date(now).toISOString(),
    stale: false,
  };
  agyModelCache.set(agyCatalogCacheKey(executable, policyRevision), {
    entry,
    expiresAt: now + AGY_CATALOG_TTL_MS,
  });
  return entry;
}

export function clearAgyModelCacheForTests(): void {
  agyModelCache.clear();
}

/** Parse `agy models` stdout lines (`<slug>  <Display Name>`) preserving exact vendor IDs. */
export function parseAgyModelsOutput(stdout: string): BackendModelOption[] {
  const seen = new Set<string>();
  const models: BackendModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    // Strip ANSI escape sequences and spinner carriage returns cleanly.
    const stripped = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const crIdx = stripped.lastIndexOf('\r');
    const cleaned = (crIdx >= 0 ? stripped.slice(crIdx + 1) : stripped).trim();
    if (!cleaned) { continue; }
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]{1,119})(?:\t+|\s{2,})(.+)$/.exec(cleaned);
    if (!match) { continue; }
    const id = match[1]!;
    const label = match[2]!.trim();
    if (!id || !label || seen.has(id)) { continue; }
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

function parseAgyUsage(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
  const obj = raw as Record<string, unknown>;
  const parsed = vendorUsage({
    inputTokens: obj.input_tokens,
    outputTokens: obj.output_tokens,
    cachedInputTokens: obj.cache_read_tokens,
  });
  return parsed.inputTokens !== undefined || parsed.outputTokens !== undefined ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function formatVendorValue(value: unknown): string {
  if (typeof value === 'string') { return value; }
  if (value === null || value === undefined) { return ''; }
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function normalizeAgyToolCall(rawName: string, rawParams: unknown): {
  name: string;
  input: Record<string, unknown>;
  metadata?: ToolEventMetadata;
} {
  const params = isRecord(rawParams) ? rawParams : {};
  if (rawName === 'call_mcp_tool') {
    const server = typeof params.ServerName === 'string' && params.ServerName
      ? params.ServerName
      : typeof params.serverName === 'string' && params.serverName
        ? params.serverName
        : undefined;
    const tool = typeof params.ToolName === 'string' && params.ToolName
      ? params.ToolName
      : typeof params.toolName === 'string' && params.toolName
        ? params.toolName
        : undefined;
    if (server && tool) {
      const mcpArgs = isRecord(params.Arguments)
        ? params.Arguments
        : isRecord(params.arguments)
          ? params.arguments
          : {};
      return {
        name: `mcp.${server}.${tool}`,
        input: mcpArgs,
        metadata: { mcpServerId: server, mcpOperation: 'direct' },
      };
    }
  }
  const eagerMcpMatch = /^mcp_([a-zA-Z0-9][a-zA-Z0-9-]*)_([a-zA-Z0-9_-]+)$/.exec(rawName);
  if (eagerMcpMatch) {
    const server = eagerMcpMatch[1]!;
    const tool = eagerMcpMatch[2]!;
    return {
      name: `mcp.${server}.${tool}`,
      input: params,
      metadata: { mcpServerId: server, mcpOperation: 'direct' },
    };
  }
  const input: Record<string, unknown> = { ...params };
  const pathVal = params.Path ?? params.TargetFile ?? params.DirectoryPath ?? params.SearchDirectory;
  if (typeof pathVal === 'string' && input.path === undefined) { input.path = pathVal; }
  if (typeof params.CommandLine === 'string' && input.command === undefined) { input.command = params.CommandLine; }
  if (typeof params.Query === 'string' && input.query === undefined) { input.query = params.Query; }
  if (typeof params.Pattern === 'string' && input.pattern === undefined) { input.pattern = params.Pattern; }
  if (typeof params.StartLine === 'number' && input.startLine === undefined) { input.startLine = params.StartLine; }
  if (typeof params.EndLine === 'number' && input.endLine === undefined) { input.endLine = params.EndLine; }
  if (typeof params.Url === 'string' && input.url === undefined) { input.url = params.Url; }
  if (typeof params.Prompt === 'string' && input.prompt === undefined) { input.prompt = params.Prompt; }
  return { name: rawName, input };
}

export class AgyCliRunner extends BaseCliAgentRunner {
  readonly agentId = 'agy-cli';
  readonly capabilities = AGY_BACKEND_CAPABILITIES;
  protected readonly defaultBinaryName = 'agy';
  protected override readonly allowStreamedTextFallback = true;

  private activeTools = new Map<number, { id: string; name: string; metadata?: ToolEventMetadata; startedAt: number }>();
  private activeSubagents = new Map<string, { conversationId?: string; toolName?: string }>();

  override async execute(task: string) {
    this.activeTools.clear();
    this.activeSubagents.clear();
    return super.execute(task);
  }

  protected override formatStdinPrompt(prompt: string): string {
    return JSON.stringify({
      event: 'user',
      message: { content: prompt },
    }) + '\n';
  }

  protected buildArgs(options: { readOnly: boolean; resumeVendorSessionId?: string }): string[] {
    const args = ['--output-format', 'stream-json', '--input-format', 'stream-json'];
    if (options.readOnly) {
      // Defensive guard (assertCliBackendPermitted already blocks read-only since controlledReadOnly=false).
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
    }
    if (options.resumeVendorSessionId) {
      args.push('--resume', options.resumeVendorSessionId);
    }
    if (this.config.model) {
      args.push('--model', this.config.model);
    }
    return args;
  }

  protected parseJsonLine(line: string): ParsedVendorEvent | ParsedVendorEvent[] | null {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) { return null; }
      parsed = value as Record<string, unknown>;
    } catch {
      return null;
    }

    const eventType = parsed.event;
    if (eventType === 'init') {
      this.activeTools.clear();
      this.activeSubagents.clear();
      const convId = typeof parsed.conversation_id === 'string' && parsed.conversation_id
        ? parsed.conversation_id
        : undefined;
      return {
        turn: 'started',
        ...(convId ? { vendorSessionId: convId } : {}),
      };
    }

    if (eventType === 'step_update' && isRecord(parsed.step_update)) {
      const update = parsed.step_update;
      const stepType = typeof update.step_type === 'string' ? update.step_type : '';
      const state = typeof update.state === 'string' ? update.state.toUpperCase() : '';
      const stepIdx = typeof update.step_index === 'number' && Number.isFinite(update.step_index)
        ? update.step_index
        : -1;

      if (stepType === 'agent_response') {
        const events: ParsedVendorEvent[] = [];
        const thinking = typeof update.thinking_delta === 'string'
          ? update.thinking_delta
          : typeof update.thought_delta === 'string'
            ? update.thought_delta
            : '';
        if (thinking.length > 0) {
          events.push({ thinkingDelta: thinking });
        }
        if (typeof update.text_delta === 'string' && update.text_delta.length > 0) {
          events.push({ textDelta: update.text_delta });
        }
        if (events.length === 1) { return events[0]!; }
        if (events.length > 1) { return events; }
        return { ignore: true };
      }

      if (stepType === 'thinking' || stepType === 'thought') {
        const thinking = typeof update.thinking_delta === 'string'
          ? update.thinking_delta
          : typeof update.text_delta === 'string'
            ? update.text_delta
            : typeof update.content === 'string'
              ? update.content
              : typeof update.text === 'string'
                ? update.text
                : '';
        return thinking.length > 0 ? { thinkingDelta: thinking } : { ignore: true };
      }

      if (stepType === 'tool' || stepType === 'command' || stepType === 'mcp') {
        const toolInfo = isRecord(update.tool_info) ? update.tool_info : undefined;
        const rawName = typeof update.tool_name === 'string' && update.tool_name
          ? update.tool_name
          : typeof toolInfo?.name === 'string' && toolInfo.name
            ? toolInfo.name
            : stepType;
        const toolCallId = stepIdx >= 0 ? `agy-step-${stepIdx}` : undefined;
        const normalized = normalizeAgyToolCall(rawName, toolInfo?.parameters);

        if (state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING') {
          if (stepIdx < 0 || !this.activeTools.has(stepIdx)) {
            if (stepIdx >= 0 && toolCallId) {
              this.activeTools.set(stepIdx, {
                id: toolCallId,
                name: normalized.name,
                metadata: normalized.metadata,
                startedAt: Date.now(),
              });
            }
            return {
              toolStart: {
                id: toolCallId,
                name: normalized.name,
                input: normalized.input,
                ...(normalized.metadata ? { metadata: normalized.metadata } : {}),
              },
            };
          }
          return { ignore: true };
        }

        if (state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELLED') {
          const existing = stepIdx >= 0 ? this.activeTools.get(stepIdx) : undefined;
          if (stepIdx >= 0) {
            this.activeTools.delete(stepIdx);
          }
          const durationMs = typeof update.duration_seconds === 'number' && Number.isFinite(update.duration_seconds)
            ? Math.max(0, Math.round(update.duration_seconds * 1000))
            : existing
              ? Math.max(0, Date.now() - existing.startedAt)
              : 0;
          const errorText = typeof toolInfo?.error === 'string' && toolInfo.error.trim()
            ? toolInfo.error
            : typeof update.error === 'string' && update.error.trim()
              ? update.error
              : '';
          const rawOutput = toolInfo?.output !== undefined ? toolInfo.output : update.output;
          const output = errorText || formatVendorValue(rawOutput);
          const success = state === 'DONE' && !errorText;
          const endEvent: ParsedVendorEvent = {
            toolEnd: {
              id: existing?.id ?? toolCallId,
              name: existing?.name ?? normalized.name,
              output,
              success,
              durationMs,
              ...(existing?.metadata ?? normalized.metadata ? { metadata: existing?.metadata ?? normalized.metadata } : {}),
            },
          };
          if (!existing && stepIdx >= 0) {
            return [
              {
                toolStart: {
                  id: toolCallId,
                  name: normalized.name,
                  input: normalized.input,
                  ...(normalized.metadata ? { metadata: normalized.metadata } : {}),
                },
              },
              endEvent,
            ];
          }
          return endEvent;
        }
        return { ignore: true };
      }

      if (stepType === 'subagent') {
        const subagentInfo = isRecord(update.subagent_info) ? update.subagent_info : undefined;
        const rawSubs = Array.isArray(subagentInfo?.subagents) ? subagentInfo.subagents : [];
        const toolName = typeof update.tool_name === 'string' ? update.tool_name : undefined;
        const isAsyncSpawn = toolName === 'invoke_subagent';
        const errorText = typeof update.error === 'string' && update.error.trim()
          ? update.error
          : typeof subagentInfo?.error === 'string' && subagentInfo.error.trim()
            ? subagentInfo.error
            : '';
        const events: ParsedVendorEvent[] = [];

        rawSubs.forEach((rawSub, index) => {
          if (!isRecord(rawSub)) { return; }
          const id = `agy-sub-${stepIdx >= 0 ? stepIdx : '0'}-${index}`;
          const agentType = typeof rawSub.type_name === 'string' && rawSub.type_name ? rawSub.type_name : undefined;
          const agentName = typeof rawSub.role === 'string' && rawSub.role.trim()
            ? rawSub.role.trim()
            : agentType ?? 'Subagent';
          const description = typeof rawSub.initial_prompt === 'string' && rawSub.initial_prompt.trim()
            ? rawSub.initial_prompt.trim()
            : agentName;
          const convId = typeof rawSub.conversation_id === 'string' && rawSub.conversation_id
            ? rawSub.conversation_id
            : undefined;
          const summary = typeof rawSub.summary === 'string' && rawSub.summary.trim()
            ? rawSub.summary.trim()
            : undefined;

          if (state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING') {
            this.activeSubagents.set(id, { conversationId: convId, toolName });
            events.push({
              subtaskStart: { id, agentName, agentType, turnId: convId, description, external: true },
            });
          } else if (state === 'DONE') {
            if (isAsyncSpawn) {
              this.activeSubagents.set(id, { conversationId: convId, toolName });
              events.push({
                subtaskStart: { id, agentName, agentType, turnId: convId, description, external: true },
              });
            } else {
              const seen = this.activeSubagents.has(id);
              this.activeSubagents.delete(id);
              if (!seen) {
                events.push({
                  subtaskStart: { id, agentName, agentType, turnId: convId, description, external: true },
                });
              }
              events.push({
                subtaskEnd: { id, success: !errorText, summary: errorText || summary },
              });
            }
          } else if (state === 'ERROR' || state === 'FAILED' || state === 'CANCELLED') {
            const seen = this.activeSubagents.has(id);
            this.activeSubagents.delete(id);
            if (!seen) {
              events.push({
                subtaskStart: { id, agentName, agentType, turnId: convId, description, external: true },
              });
            }
            events.push({
              subtaskEnd: { id, success: false, summary: errorText || summary },
            });
          }
        });

        if (events.length === 1) { return events[0]!; }
        if (events.length > 1) { return events; }
        return { ignore: true };
      }

      if (stepType === 'system_message') {
        const senderId = typeof update.sender_conversation_id === 'string' && update.sender_conversation_id.trim()
          ? update.sender_conversation_id.trim()
          : typeof update.from_conversation_id === 'string' && update.from_conversation_id.trim()
            ? update.from_conversation_id.trim()
            : undefined;
        if (senderId) {
          for (const [subId, meta] of this.activeSubagents.entries()) {
            if (meta.conversationId === senderId) {
              this.activeSubagents.delete(subId);
              return { subtaskEnd: { id: subId, success: true } };
            }
          }
          // Explicit unmatched sender ID must never close an unrelated subagent.
          return { ignore: true };
        }
        if (state === 'DONE' && this.activeSubagents.size === 1) {
          const entry = this.activeSubagents.entries().next().value;
          if (entry && entry[1].toolName === 'invoke_subagent') {
            this.activeSubagents.delete(entry[0]);
            return { subtaskEnd: { id: entry[0], success: true } };
          }
        }
        return { ignore: true };
      }

      return { ignore: true };
    }

    if (eventType === 'result' && isRecord(parsed.result)) {
      const result = parsed.result;
      const convId = typeof result.conversation_id === 'string' && result.conversation_id
        ? result.conversation_id
        : undefined;
      const usage = parseAgyUsage(result.usage);
      const isError = result.status === 'ERROR';
      const events: ParsedVendorEvent[] = [];
      for (const tool of this.activeTools.values()) {
        events.push({
          toolEnd: {
            id: tool.id,
            name: tool.name,
            output: '',
            success: !isError,
            durationMs: Math.max(0, Date.now() - tool.startedAt),
            ...(tool.metadata ? { metadata: tool.metadata } : {}),
          },
        });
      }
      this.activeTools.clear();
      for (const subId of this.activeSubagents.keys()) {
        events.push({
          subtaskEnd: { id: subId, success: !isError },
        });
      }
      this.activeSubagents.clear();
      if (isError) {
        const message = typeof result.error === 'string' && result.error.trim()
          ? result.error
          : 'Antigravity CLI error';
        events.push({
          error: message,
          ...(convId ? { vendorSessionId: convId } : {}),
        });
      } else {
        events.push({
          turn: 'completed',
          ...(convId ? { vendorSessionId: convId } : {}),
          ...(typeof result.response === 'string' ? { summary: result.response } : {}),
          ...(usage ? { cumulativeUsage: usage } : {}),
        });
      }
      return events.length === 1 ? events[0]! : events;
    }

    return typeof eventType === 'string' ? { ignore: true } : null;
  }
}
