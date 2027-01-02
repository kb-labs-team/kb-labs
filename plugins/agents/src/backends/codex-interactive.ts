import { ToolManager } from '../core/tools/tool-manager.js';
import { canonicalJson } from '../core/tools/canonical-json.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { TaskResult } from '../contracts/index.js';
import { ChangeTrackingMiddleware } from '../core/middleware/builtin/change-tracking-middleware.js';
import { PendingOperations } from '../core/tools/pending-operations.js';
import { isToolPermittedByAccessProfile } from '../core/tools/access-profile.js';
import { toolCallTouchesBuildManifest } from '../core/tools/safe-commands.js';
import { authorizeTool } from '../core/tools/tool-authority.js';
import { createWireToolRegistry } from '../core/tools/wire-tool-name.js';
import { saveContextSnapshot } from '../core/planning/context-snapshot.js';
import { mergeCliEphemeralEnv } from './runner-mcp-lease.js';
import { sanitizeSafeIdentifier, sanitizeToolInput, sanitizeToolMetadata } from './base-cli-runner.js';
import { StreamingSecretRedactor, redactSecrets } from './redactor.js';
import type { CliRunnerConfig } from './types.js';

// Do not expose delegation, settings, credentials or implicit vendor tools.
const allowed = new Set([
  'skill_read', 'fs_read', 'fs_list', 'fs_write', 'fs_patch', 'fs_replace', 'grep_search',
  'glob_search', 'shell_exec', 'plugin_propose_enable',
]);
const object = z.record(z.string(), z.unknown());
const frame = z.object({
  method: z.string().optional(), id: z.union([z.number(), z.string()]).optional(),
  params: object.optional(), result: object.optional(), error: z.object({ message: z.string() }).optional(),
});
const call = z.object({
  threadId: z.string(), turnId: z.string(), callId: z.string(), tool: z.string(),
  arguments: object, namespace: z.null().optional(),
});
const usage = z.object({ total: z.object({
  inputTokens: z.number(), outputTokens: z.number(), cachedInputTokens: z.number().optional(),
}) });

/** A fresh dynamic-only turn. The host owns the tools, decisions and project history. */
export async function runIsolatedTurn(
  executable: string, config: CliRunnerConfig, interactive: NonNullable<CliRunnerConfig['interactive']>,
  task: string, signal: AbortSignal, attach: (child: ChildProcess | null) => void, stop: () => void, terminate: () => void,
): Promise<TaskResult> {
  const started = Date.now();
  const manager = new ToolManager({
    onToolExecuted: async (tool, input, result) => {
      if (tool.source === 'mcp') { return; }
      if (toolCallTouchesBuildManifest(tool.shortName, input, result)) {
        await interactive.onManifestTouched?.();
      }
    },
    authorize: async (tool, input, mcpTarget) => {
      const effectiveMode = config.toolPolicyMode === 'auto' ? 'auto' : 'ask';
      const decision = await authorizeTool({
        name: tool.shortName, capability: tool.capability, readOnly: tool.readOnly, isMcp: tool.source === 'mcp', mcpTarget,
        accessProfile: config.accessProfileId, workingDir: config.workingDir,
        nonHumanPrincipal: interactive.nonHumanPrincipal,
        input, signal,
      }, effectiveMode, interactive);
      if (signal.aborted || child.exitCode !== null || child.signalCode !== null) {
        return { allowed: false, reason: 'Codex turn stopped.' };
      }
      return decision;
    },
  });
  for (const pack of interactive.packs) { manager.register(pack); }
  const tools = new Map(manager.getTools().filter(tool => {
    const isMcp = tool.source === 'mcp';
    if (!isMcp && (tool.packId !== 'core' || !allowed.has(tool.shortName))) { return false; }
    return !manager.discoveryDenial(tool) && isToolPermittedByAccessProfile(config.accessProfileId, {
      name: tool.shortName, capability: tool.capability, readOnly: tool.readOnly, isMcp,
    }).allowed;
  }).map(tool => [tool.qualifiedName, tool]));
  const wireRegistry = createWireToolRegistry([...tools.values()]);
  const unresolved = new Map<string, string>();
  const common = { agentId: 'codex-cli', runId: config.runId, sessionId: config.sessionId };
  const event = () => ({ ...common, timestamp: new Date().toISOString() });
  const emit = config.onEvent;
  emit?.({ ...event(), type: 'agent:start', data: {
    task: redactSecrets(task), tier: 'codex', maxIterations: 1, toolCount: tools.size,
  } });
  let failure = '';
  let summary = '';
  let completed = false;
  let thread = '';
  let turn = '';
  let counts: z.infer<typeof usage>['total'] | undefined;
  const tracker = new ChangeTrackingMiddleware({ ...common, workingDir: config.workingDir });
  const fileChanges: NonNullable<TaskResult['fileChanges']> = [];
  const filesRead = new Set<string>();
  const calls = new Set<string>();
  const streamedReasoningItems = new Set<string>();
  const streamRedactor = new StreamingSecretRedactor();
  const thinkingRedactor = new StreamingSecretRedactor();
  let lastStreamKind: 'text' | 'thinking' | null = null;
  const flushStream = (force = true) => {
    const safe = force ? streamRedactor.flush() : streamRedactor.flushIfSafe();
    if (safe) { emit?.({ ...event(), type: 'llm:stream', data: { chunk: safe } }); }
  };
  const flushThinking = (force = true) => {
    const safe = force ? thinkingRedactor.flush() : thinkingRedactor.flushIfSafe();
    if (safe) { emit?.({ ...event(), type: 'thinking:chunk', data: { content: safe } }); }
  };
  const flushAllBuffers = () => {
    if (lastStreamKind === 'thinking') {
      flushThinking();
      flushStream();
    } else {
      flushStream();
      flushThinking();
    }
    lastStreamKind = null;
  };
  const pending = new PendingOperations();
  const MAX_STDERR_BYTES = 64 * 1024;
  let capturedStderr = '';
  const stderrRedactor = new StreamingSecretRedactor();
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    env: mergeCliEphemeralEnv(process.env, config.ephemeralEnv), cwd: config.workingDir, detached: process.platform !== 'win32',
    stdio: 'pipe',
  });
  attach(child);
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  const abort = (error: Error) => { failure ||= redactSecrets(error.message); stop(); };
  child.on('error', abort);
  child.stdin.on('error', abort);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    const safe = stderrRedactor.push(chunk);
    if (safe && capturedStderr.length < MAX_STDERR_BYTES) {
      capturedStderr += safe.slice(0, MAX_STDERR_BYTES - capturedStderr.length);
    }
  });
  const timer = setTimeout(() => abort(new Error('Codex App Server timed out.')), config.timeoutMs ?? 600000);
  timer.unref();
  const send = (payload: unknown) => {
    if (signal.aborted || child.stdin.destroyed) {throw new Error('Codex turn stopped.');}
    child.stdin.write(JSON.stringify(payload) + '\n');
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'kb-labs-agents', version: '1' }, capabilities: { experimentalApi: true },
    } });
    // Process serially so two simultaneous requests cannot share a decision.
    for await (const line of lines) {
      if (signal.aborted) {break;}
      if (line.length > 4_000_000) {throw new Error('Codex frame exceeds the size limit.');}
      const msg = frame.parse(JSON.parse(line));
      if (msg.error) {throw new Error(msg.error.message);}
      const params = msg.params ?? {};
      if (!msg.method && msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'thread/start', params: {
          ephemeral: true, isolatedDynamicTools: true, environments: [], model: config.model,
          baseInstructions: 'You are a project agent in KB Labs Studio. Use the supplied tools for real work. Verify the result. Never claim activation without evidence. Respect declined actions.',
          developerInstructions: config.systemInstructions || 'Stay inside the selected project.',
          dynamicTools: Array.from(tools.values(), ({ qualifiedName, definition: { function: fn } }) => ({
            type: 'function', name: wireRegistry.toWire(qualifiedName), description: fn.description, inputSchema: fn.parameters,
          })),
        } });
      } else if (!msg.method && msg.id === 2) {
        if (msg.result?.isolatedDynamicTools !== true) {throw new Error('Codex did not confirm isolated tools. Update Codex CLI.');}
        thread = z.object({ id: z.string().min(1) }).parse(msg.result.thread).id;
        const text = interactive.history ? 'Prior conversation:\n' + interactive.history + '\nCurrent request:\n' + task : task;
        send({ id: 3, method: 'turn/start', params: {
          threadId: thread,
          input: [{ type: 'text', text }],
          ...(config.effort ? { effort: config.effort } : {}),
        } });
      } else if (!msg.method && msg.id === 3) {
        turn = z.object({ id: z.string().min(1) }).parse(msg.result?.turn).id;
      } else if (msg.method === 'item/tool/call' && msg.id !== undefined) {
        const input = call.parse(params);
        if (!thread || !turn || input.threadId !== thread || input.turnId !== turn || calls.has(input.callId)) {
          throw new Error('Unexpected Codex tool request.');
        }
        calls.add(input.callId);
        const internalToolName = wireRegistry.fromWire(input.tool);
        const tool = tools.get(internalToolName);
        if (!tool) {throw new Error('Codex requested an unavailable tool.');}
        const startedTool = Date.now();
        const toolName = internalToolName;
        const args = input.arguments;
        const visible = tool.source === 'mcp'
          ? sanitizeToolInput(args)
          : Object.fromEntries(['command','path','cwd','directory'].flatMap(key =>
            typeof args[key] === 'string' ? [[key, redactSecrets(args[key]).slice(0, 1000)]] : []));
        const mcpIdentity = tool.source === 'mcp' && tool.mcpServerId
          ? { mcpServerId: tool.mcpServerId, ...(tool.mcpOperation ? { mcpOperation: tool.mcpOperation } : {}) }
          : undefined;
        flushAllBuffers();
        const safeCallId = sanitizeSafeIdentifier(input.callId);
        emit?.({ ...event(), ...(safeCallId ? { toolCallId: safeCallId } : {}), type: 'tool:start', data: { toolName, input: visible, ...(mcpIdentity ? { metadata: mcpIdentity } : {}) } });
        const result = await manager.execute(toolName, args);
        if (signal.aborted || child.exitCode !== null || child.signalCode !== null) {break;}
        if (result.metadata?.policyDenied) { failure = result.error ?? 'Tool access denied'; }
        const output = redactSecrets(result.output || result.error || (result.success ? 'Done' : 'Tool failed')).slice(0, 24000);
        if (tool.source === 'mcp') {
          const key = canonicalJson(manager.operationIdentity(toolName, args));
          if (result.success) { unresolved.delete(key); }
          else { unresolved.set(key, toolName); }
        } else {
          if (result.success && tool.shortName === 'fs_read' && typeof args.path === 'string') {filesRead.add(args.path);}
          const changes = await tracker.capture(config.sessionId, config.runId, tool.shortName, args, result);
          fileChanges.push(...changes);
          if (!tool.readOnly) { pending.record(tool.shortName, args, result.success, output, result.metadata); }
        }
        const safeMetadata = sanitizeToolMetadata({
          ...(mcpIdentity ?? {}),
          ...(result.metadata ?? {}),
        });
        emit?.({ ...event(), ...(safeCallId ? { toolCallId: safeCallId } : {}), type: 'tool:end', data: { toolName, durationMs: Date.now() - startedTool, success: result.success, output, ...(safeMetadata ? { metadata: safeMetadata } : {}) } });
        send({ id: msg.id, result: { success: result.success, contentItems: [{ type: 'inputText', text: output }] } });
        if (failure) {break;}
      } else if (msg.method && msg.id !== undefined) {
        send({ id: msg.id, error: { code: -32601, message: 'Unsupported Codex server request.' } });
      } else if (thread && params.threadId === thread) {
        if (msg.method === 'thread/tokenUsage/updated') {
          counts = usage.safeParse(params.tokenUsage).data?.total ?? counts;
        } else if (msg.method === 'item/agentMessage/delta' && turn && params.turnId === turn && typeof params.delta === 'string') {
          if (lastStreamKind === 'thinking') { flushThinking(false); }
          lastStreamKind = 'text';
          const safeChunk = streamRedactor.push(params.delta);
          if (safeChunk) { emit?.({ ...event(), type: 'llm:stream', data: { chunk: safeChunk } }); }
        } else if ((msg.method === 'item/reasoning/summaryTextDelta' || msg.method === 'item/reasoning/textDelta') && turn && params.turnId === turn && typeof params.delta === 'string') {
          if (lastStreamKind === 'text') { flushStream(false); }
          lastStreamKind = 'thinking';
          if (typeof params.itemId === 'string' && params.itemId) { streamedReasoningItems.add(params.itemId); }
          const safeThinking = thinkingRedactor.push(params.delta);
          if (safeThinking) { emit?.({ ...event(), type: 'thinking:chunk', data: { content: safeThinking } }); }
        } else if (msg.method === 'item/completed' && params.turnId === turn) {
          const item = object.parse(params.item);
          if (item.type === 'agentMessage' && typeof item.text === 'string' &&
              (item.phase == null || item.phase === 'final_answer')) {
            summary = redactSecrets(item.text);
          } else if (item.type === 'reasoning') {
            const itemId = typeof item.id === 'string' ? item.id : '';
            if (!itemId || !streamedReasoningItems.has(itemId)) {
              const summaryText = Array.isArray(item.summary)
                ? item.summary.filter((s): s is string => typeof s === 'string').join('\n')
                : typeof item.text === 'string'
                  ? item.text
                  : '';
              if (summaryText) {
                if (lastStreamKind === 'text') { flushStream(false); }
                lastStreamKind = 'thinking';
                const safeThinking = thinkingRedactor.push(summaryText);
                if (safeThinking) { emit?.({ ...event(), type: 'thinking:chunk', data: { content: safeThinking } }); }
              }
            }
          }
        } else if (msg.method === 'turn/completed') {
          flushAllBuffers();
          const end = object.parse(params.turn);
          if (!turn || end.id !== turn) {throw new Error('Unexpected Codex turn.');}
          completed = end.status === 'completed';
          if (!completed) {failure = redactSecrets(String(object.safeParse(end.error).data?.message ?? 'Codex turn failed.'));}
          break;
        }
      }
    }
  } catch (error) {
    failure ||= error instanceof Error ? redactSecrets(error.message).slice(0, 500) : 'Codex request failed.';
  } finally {
    clearTimeout(timer);
    lines.close();
    flushAllBuffers();
    if (signal.aborted) {failure ||= 'Run stopped.';}
    if (child.exitCode === null && child.signalCode === null) {terminate();}
    await closed;
    const tailStderr = stderrRedactor.flush();
    if (tailStderr && capturedStderr.length < MAX_STDERR_BYTES) {
      capturedStderr += tailStderr.slice(0, MAX_STDERR_BYTES - capturedStderr.length);
    }
    attach(null);
  }
  if (!completed || !summary.trim()) {
    const stderrHint = capturedStderr.trim().slice(-500);
    failure ||= stderrHint
      ? `Codex did not finish with a final answer. ${stderrHint}`
      : 'Codex did not finish with a final answer.';
  }
  const pendingFailure = pending.error();
  // Preserve the completed vendor explanation separately from the tool outcome.
  // Never recover output from a denied, aborted or unfinished turn.
  const diagnostic = !failure && pendingFailure && !unresolved.size && !fileChanges.length ? summary : undefined;
  failure ||= pendingFailure ?? '';
  if (unresolved.size) { failure ||= 'Unresolved MCP calls: ' + [...new Set(unresolved.values())].join(', '); }
  const created = new Set(fileChanges.filter(c => c.isNew).map(c => c.filePath));
  const result = {
    success: !failure, summary: failure || summary, iterations: 1, durationMs: Date.now() - started,
    fileChanges, filesCreated: [...created], filesRead: [...filesRead],
    filesModified: [...new Set(fileChanges.map(c => c.filePath).filter(path => !created.has(path)))],
    tokensUsed: counts ? counts.inputTokens + counts.outputTokens : 0, ...(failure ? { error: failure } : {}),
  };
  if (counts && typeof counts.inputTokens === 'number' && counts.inputTokens >= 0) {
    await saveContextSnapshot(config.sessionStorageDir ?? config.workingDir, config.sessionId, {
      id: `ctx-codex-${Date.now()}`,
      runId: config.runId,
      iteration: 1,
      timestamp: new Date().toISOString(),
      modelWindowTokens: config.contextWindow ?? null,
      summaryThroughSequence: 0,
      sources: [{
        kind: 'other',
        name: config.model ? `Codex CLI (${config.model})` : 'Codex CLI',
        tokens: counts.inputTokens,
      }],
      totalTokens: counts.inputTokens,
      cache: {
        status: 'reported',
        inputTokens: counts.inputTokens,
        ...(typeof counts.cachedInputTokens === 'number' ? { cachedTokens: counts.cachedInputTokens } : {}),
      },
    }).catch(() => undefined);
  }
  emit?.({ ...event(), type: 'agent:end', data: diagnostic ? { ...result, answer: diagnostic } : result,
    metadata: { backendId: 'codex', usage: counts } });
  return result;
}
