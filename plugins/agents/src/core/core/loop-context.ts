/**
 * LoopContextImpl — implements LoopContext from @kb-labs/agents/sdk.
 *
 * Provides the infrastructure primitives that LinearExecutionLoop calls:
 *   - appendMessage()   — the only way to mutate message history
 *   - callLLM()         — LLM call with beforeLLMCall/afterLLMCall middleware
 *   - executeTools()    — tool execution with beforeToolExec/afterToolExec middleware
 *
 * All business logic lives in the ExecutionLoop (LinearExecutionLoop).
 * LoopContextImpl is intentionally stateless between calls.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { SessionArtifactStore } from '../../store/index.js';
import { validatePath } from '../../tools/utils.js';
import { toolPreview } from '../output-processors/preview.js';
import { setTimeout as delay } from 'node:timers/promises';
import * as path from 'node:path';
import type { IterationSnapshot, RunEvaluation } from '../../contracts/index.js';
import type { LLMMessage } from '@kb-labs/sdk';
import type {
  LoopContext,
  LLMCallResult,
  ToolCallInput,
  ToolOutput,
  RunContext,
  LLMCtx,
  ToolExecCtx,
  ControlAction,
} from '../../sdk/index.js';
import type { ILLM } from '@kb-labs/sdk';
import type { LLMReasoningEffort } from '@kb-labs/sdk/adapters';
import type { MiddlewarePipeline } from '../middleware/pipeline.js';
import type { ToolExecutor } from './tool-executor.js';
import type { RunToolLoading } from './run-tool-loading.js';
import { randomUUID } from 'node:crypto';
import { ContextHistory } from '../planning/context-history.js';
import { estimateRequestContext, saveContextSnapshot, type ContextSnapshot, type PromptSection } from '../planning/context-snapshot.js';

interface ContextCapture {
  root: string;
  sessionId: string;
  systemSections: PromptSection[];
  mcpToolNames: ReadonlySet<string>;
  modelWindowTokens: number | null;
}

export class LoopContextImpl implements LoopContext {
  readonly run: RunContext;
  private advertisedTools = new Set<string>();

  constructor(
    run: RunContext,
    private readonly messages: LLMMessage[],   // mutable backing array
    private readonly llm: ILLM,
    private readonly pipeline: MiddlewarePipeline,
    private readonly executor: ToolExecutor,
    private readonly onTokensConsumed: (delta: number) => void,
    private readonly runEvaluator: (run: RunContext, snapshot: IterationSnapshot) => Promise<RunEvaluation | null>,
    private readonly beforeBoundary?: () => void,
    private readonly reasoningEffort?: LLMReasoningEffort,
    private readonly usageMetadata?: {
      tier: 'small' | 'medium' | 'large';
      usageCategory: 'main' | 'child';
      runId?: string;
      sessionId?: string;
    },
    private readonly contextCapture?: ContextCapture,
    private readonly toolLoading?: RunToolLoading,
    private readonly onQuotaCheck?: () => Promise<void>,
  ) {
    this.run = run;
  }

  // ── LoopContext API ────────────────────────────────────────────────────────

  appendMessage(message: LLMMessage): void {
    this.messages.push(message);
  }

  async beforeIteration(): Promise<ControlAction> {
    this.beforeBoundary?.();
    await this.onQuotaCheck?.();
    return this.pipeline.beforeIteration(this.run);
  }

  async afterIteration(): Promise<void> {
    await this.pipeline.afterIteration(this.run);
    await this.onQuotaCheck?.();
  }

  async callLLM(): Promise<LLMCallResult> {
    if (this.toolLoading) { this.run.tools = this.toolLoading.getTools(); }
    const llmCtx: LLMCtx = {
      run: this.run,
      messages: [...this.messages],
      tools: this.run.tools,
    };

    // Apply beforeLLMCall middleware patch
    const patch = await this.pipeline.beforeLLMCall(llmCtx);

    let messages = patch.messages ?? llmCtx.messages;
    const projectInstructions = this.executor.getProjectInstructions();
    if (projectInstructions.length > 0) {
      // Instructions are scoped by their checkout-relative path and live outside the sliding history.
      const instructionMessages = projectInstructions.map((item): LLMMessage => ({
        role: 'system',
        content: `Applicable within the directory containing this file:\n--- ${item.path} ---\n${item.content}`,
        metadata: { projectInstructionPath: item.path },
      }));
      const offset = messages[0]?.role === 'system' ? 1 : 0;
      messages = [...messages.slice(0, offset), ...instructionMessages, ...messages.slice(offset)];
    }
    const tools = patch.tools ?? llmCtx.tools;
    this.advertisedTools = new Set(tools.map(tool => tool.name));
    const temperature = patch.temperature;
    const toolChoice = patch.toolChoice;

    let snapshot: ContextSnapshot | undefined;
    if (this.contextCapture) {
      try {
        const capture = this.contextCapture;
        const state = await ContextHistory.read(capture.root, capture.sessionId);
        snapshot = {
          ...estimateRequestContext({ messages, tools, systemSections: capture.systemSections, mcpToolNames: capture.mcpToolNames,
            ...(this.toolLoading ? { dynamicToolNames: this.toolLoading.dynamicNames(tools) } : {}) }),
          id: randomUUID(), runId: this.usageMetadata?.runId, iteration: this.run.iteration,
          timestamp: new Date().toISOString(), modelWindowTokens: capture.modelWindowTokens,
          summaryThroughSequence: state.summary?.throughSequence ?? 0, cache: { status: 'unknown' },
        };
      } catch { /* Context reporting must not prevent generation. */ }
    }
    const saveSnapshot = async () => {
      if (!snapshot || !this.contextCapture) { return; }
      try { await saveContextSnapshot(this.contextCapture.root, this.contextCapture.sessionId, snapshot); }
      catch { /* Context reporting is best effort. */ }
    };

    // Call LLM
    let rawResponse: Awaited<ReturnType<NonNullable<ILLM['chatWithTools']>>>;
    let delivered = false;
    const generate = async () => {
      let active = true;
      try {
        return await this.llm.chatWithTools!(messages, {
          tools,
          signal: this.run.abortSignal,
          onTextDelta: chunk => {
            if (active && chunk && !this.run.abortSignal.aborted && !this.run.aborted) {
              delivered = true;
              this.run.eventBus.emit('llm:stream', { iteration: this.run.iteration, chunk });
            }
          },
          streamToolText: { toolName: 'report', field: 'answer' },
          ...(this.usageMetadata ? { metadata: this.usageMetadata } : {}),
          ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
          ...(temperature !== undefined ? { temperature } : {}),
          ...(toolChoice !== undefined ? { toolChoice } : {}),
        });
      } finally {active = false;}
    };
    try {
      try {
        rawResponse = await generate();
      } catch (error) {
        // Retry only sampling. Re-entering the loop could replay tool work,
        // alter the assembled prompt or duplicate a streamed report.
        const closed = error instanceof Error &&
          /^(?:stream error: stream disconnected before completion: stream closed before response\.completed|VibeProxy stream ended before message_stop\.)$/.test(error.message);
        const {abortSignal, deadlineMs, meta} = this.run;
        const waitMs = 300;
        if (!closed || delivered || abortSignal.aborted || this.run.aborted ||
            meta.get<boolean>('provider', 'streamRetried') ||
            (deadlineMs !== undefined && Date.now() + waitMs >= deadlineMs)) {throw error;}
        meta.set('provider', 'streamRetried', true);
        await delay(waitMs, undefined, {signal: abortSignal});
        if (abortSignal.aborted || this.run.aborted ||
            (deadlineMs !== undefined && Date.now() >= deadlineMs)) {throw error;}
        this.run.eventBus.emit('middleware:event', {
          name: 'provider', event: 'stream_retry', data: {iteration: this.run.iteration, waitMs},
        });
        rawResponse = await generate();
      }
    } catch (err) {
      await saveSnapshot();
      throw err;
    }
    this.executor.markProjectInstructionsDelivered(projectInstructions);
    if (snapshot && typeof rawResponse.usage?.cacheReadTokens === 'number'
      && Number.isFinite(rawResponse.usage.cacheReadTokens) && rawResponse.usage.cacheReadTokens >= 0) {
      snapshot.cache = { status: 'reported', cachedTokens: rawResponse.usage.cacheReadTokens,
        ...(Number.isFinite(rawResponse.usage.promptTokens) && rawResponse.usage.promptTokens >= rawResponse.usage.cacheReadTokens
          ? { inputTokens: rawResponse.usage.promptTokens } : {}) };
    }
    await saveSnapshot();

    // Convert to LLMCallResult (SDK shape)
    const result: LLMCallResult = {
      model: rawResponse.model,
      content: rawResponse.content,
      toolCalls: (rawResponse.toolCalls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.input as Record<string, unknown>,
      })),
      usage: rawResponse.usage
        ? {
            promptTokens: rawResponse.usage.promptTokens,
            completionTokens: rawResponse.usage.completionTokens,
            cachedTokens: rawResponse.usage.cacheReadTokens,
            costUsd: rawResponse.costUsd,
          }
        : undefined,
      // stopReason: top-level field (if adapter exposes it) OR from providerUsage
      stopReason:
        (rawResponse as { stopReason?: string }).stopReason ??
        (rawResponse.usage?.providerUsage as { stopReason?: string } | undefined)?.stopReason,
    };

    // Notify token tracking
    if (result.usage) {
      this.onTokensConsumed(result.usage.promptTokens + result.usage.completionTokens);
    }

    // Append assistant message to history
    const assistantMessage: LLMMessage = {
      role: 'assistant',
      content: rawResponse.content,
      toolCalls: rawResponse.toolCalls,
    };
    this.messages.push(assistantMessage);

    // Run afterLLMCall middleware
    await this.pipeline.afterLLMCall({ ...llmCtx, messages, tools }, result);

    return result;
  }

  async executeTools(calls: ToolCallInput[]): Promise<ToolOutput[]> {
    // Only adjacent, explicitly read-only and concurrent-safe calls may overlap.
    // Every other call is a barrier for the groups on either side.
    const canonicalCalls = calls.map(call => {
      if (!this.toolLoading) { return call; }
      const internal = this.toolLoading.fromWire(call.name);
      return internal === call.name ? call : { ...call, name: internal };
    });
    const outputs: ToolOutput[] = [];
    let index = 0;
    const canOverlap = (call: ToolCallInput): boolean => {
      const tool = this.executor.getToolManager().getTool(call.name);
      return Boolean(tool?.readOnly && tool.concurrencySafe);
    };
    const execute = (call: ToolCallInput): Promise<ToolOutput> => {
      if (this.run.abortSignal.aborted || this.run.aborted) {
        return Promise.resolve({ toolCallId: call.id, output: '[cancelled]', success: false });
      }
      return this._executeSingleTool(call);
    };

    while (index < canonicalCalls.length) {
      const start = index++;
      if (canOverlap(canonicalCalls[start]!)) {
        while (index < canonicalCalls.length && canOverlap(canonicalCalls[index]!)) { index++; }
      }
      const results = await Promise.allSettled(canonicalCalls.slice(start, index).map(execute));
      for (const result of results) {
        if (result.status === 'rejected') { throw result.reason; }
        outputs.push(result.value);
      }
    }

    for (let i = 0; i < canonicalCalls.length; i++) {
      const call = canonicalCalls[i]!;
      const out = outputs[i]!;

      // Preserve the registered name even when the provider uses opaque IDs.
      this.messages.push({
        role: 'tool',
        content: await this._maybePersistOutput(out.output, call.name),
        toolCallId: out.toolCallId,
        ...(!out.success || out.metadata?.instructionSections ? {
          metadata: {
            ...(!out.success ? { isError: true } : {}),
            ...(out.metadata?.instructionSections ? { instructionSections: out.metadata.instructionSections } : {}),
          },
        } : {}),
      });
    }

    return outputs;
  }

  /** Execute a single tool call with middleware hooks. */
  private async _executeSingleTool(call: ToolCallInput): Promise<ToolOutput> {
    const restricted = this.toolLoading?.unavailableReason(call.name);
    const wireName = this.toolLoading?.toWire(call.name) ?? call.name;
    if (!restricted && this.toolLoading && !this.advertisedTools.has(wireName) && !this.advertisedTools.has(call.name)) {
      return { toolCallId: call.id, success: false, output: 'Tool is unavailable for this request. Use tool_search first.', error: 'Tool not advertised' };
    }
    const registered = this.executor.getToolManager().getTool(call.name);
    const toolCtx: ToolExecCtx = {
      mcpServerId: registered?.mcpServerId,
      mcpOperation: registered?.mcpOperation,
      run: this.run,
      toolCallId: call.id,
      toolName: call.name,
      input: call.input,
      iteration: this.run.iteration,
      abortSignal: this.run.abortSignal,
      requestId: this.run.requestId,
    };

    // Check if middleware wants to skip this tool call
    if (this.run.abortSignal.aborted) {
      return { toolCallId: call.id, output: '[cancelled]', success: false };
    }
    const decision = await this.pipeline.beforeToolExec(toolCtx);
    if (restricted) {
      const denied = {toolCallId: call.id, success: false, output: restricted, metadata: { policyDenied: true }};
      await this.pipeline.afterToolExec(toolCtx, denied);
      return denied;
    }
    if (this.run.abortSignal.aborted || decision === 'skip') {
      const output: ToolOutput = {
        toolCallId: call.id,
        output: this.run.abortSignal.aborted ? '[cancelled]' : '[skipped by middleware]',
        success: false,
      };
      await this.pipeline.afterToolExec(toolCtx, output);
      return output;
    }

    // Execute through ToolExecutor (guards + processors)
    const results = await this.executor.execute([call], this.run);
    const output = results[0] ?? {
      toolCallId: call.id,
      output: 'Tool execution returned no result',
      success: false,
    };

    // Run afterToolExec middleware
    await this.pipeline.afterToolExec(toolCtx, output);

    return output;
  }

  // ── Tool output persistence ──────────────────────────────────────────────
  // Large tool outputs are saved to disk. LLM sees a preview + file path.
  // Inspired by Claude Code maxResultSizeChars + disk persistence.

  private static readonly OUTPUT_PERSIST_THRESHOLD = 30_000; // chars — only very large outputs
  /**
   * Tools whose output is NEVER persisted to disk — agent needs full content.
   * Inspired by Claude Code: Read tool has maxResultSizeChars=Infinity.
   * Size control for these tools happens at tool level (trimOutput, maxOutputChars),
   * not at loop level.
   */
  private static readonly PERSIST_EXEMPT_TOOLS = new Set([
    'fs_read', 'fs_list', 'fs_write', 'fs_patch', 'fs_replace',
    'plan_write', 'plan_validate', 'report',
    'memory_get', 'archive_recall',
    'todo_create', 'todo_update', 'todo_get',
  ]);

  /**
   * If output exceeds threshold, persist to disk and return preview + path.
   * Otherwise return output as-is.
   */
  private async _maybePersistOutput(output: string, toolName: string): Promise<string> {
    if (!output || output.length <= LoopContextImpl.OUTPUT_PERSIST_THRESHOLD ||
        LoopContextImpl.PERSIST_EXEMPT_TOOLS.has(toolName)) {
      return output;
    }

    const root = this.executor.workingDir ?? this.run.meta.get<string>('session', 'workingDir');
    const sessionId = this.run.sessionId ?? this.run.requestId;
    try {
      if (!root) { throw new Error('No project root'); }
      const dir = new SessionArtifactStore(root).getArtifactPath(sessionId, 'tool-outputs');
      const relative = path.relative(root, path.join(dir, randomUUID() + '.txt'));
      const target = validatePath(root, relative);
      if (!target.valid) { throw new Error('Invalid tool output path'); }
      await mkdir(path.dirname(target.resolved), { recursive: true });
      await writeFile(target.resolved, output, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      // Keep the reference at the front even if another filter tightens the budget.
      return toolPreview(`[OUTPUT PERSISTED: ${relative}]\n${output}`);
    } catch {
      return toolPreview(`[Full output could not be saved]\n${output}`);
    }
  }

  async evaluateRun(snapshot: IterationSnapshot): Promise<RunEvaluation | null> {
    return this.runEvaluator(this.run, snapshot);
  }
}
