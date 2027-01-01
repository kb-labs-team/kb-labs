/**
 * ObservabilityMiddleware — bridges AgentMiddleware hooks to AgentEvent stream.
 *
 * Architecture (bus pattern):
 *   - Lifecycle hooks (beforeLLMCall, afterLLMCall, beforeToolExec, afterToolExec)
 *     emit into ctx.run.eventBus — infrastructure-level events.
 *   - onStart subscribes to eventBus and translates to UI AgentEvent stream
 *     via the onEvent callback (CLI, WebSocket, NDJSON trace).
 *   - onStart/onStop emit agent:start / agent:end directly to onEvent
 *     (lifecycle events don't go through the bus — they are one-per-run).
 *
 * Design:
 *   - order = 5 (runs before all other middlewares so events fire first)
 *   - failPolicy = 'fail-open' (observability NEVER breaks execution)
 *
 * File tracking (via run.meta):
 *   - 'files' namespace, keys: 'read', 'modified', 'created'
 *   - Populated by afterToolExec based on tool name + input
 *   - SDKAgentRunner reads these at the end to build TaskResult
 */

import { batchSnapshots } from './change-tracking-middleware.js';
import type {
  RunContext,
  LLMCtx,
  LLMCallResult,
  ToolExecCtx,
  ToolOutput,
  ContextMeta,
} from '../../../sdk/index.js';
import type {
  AgentEvent,
  AgentEventCallback,
  AgentStartEvent,
  AgentEndEvent,
  LLMStartEvent,
  IterationStartEvent,
  IterationEndEvent,
} from '../../../contracts/index.js';

// ── File-tracking tool name → operation mapping ────────────────────────────

const FILE_READ_TOOLS = new Set(['fs_read', 'fs_list']);
const FILE_WRITE_TOOLS = new Set(['fs_write', 'fs_patch', 'fs_replace']);
const FILE_CREATE_TOOLS = new Set(['fs_write']); // fs_write creates if not exists

// ── Helpers ────────────────────────────────────────────────────────────────

function now(): string {
  return new Date().toISOString();
}

function makeBase(
  type: AgentEvent['type'],
  agentId: string,
  parentAgentId: string | undefined,
  sessionId: string | undefined,
) {
  return { type, timestamp: now(), agentId, parentAgentId, sessionId };
}

function addToMeta(meta: ContextMeta, key: 'read' | 'modified' | 'created', filePath: string): void {
  const existing = meta.get<string[]>('files', key) ?? [];
  if (!existing.includes(filePath)) {
    meta.set('files', key, [...existing, filePath]);
  }
}

function trackFilesInMeta(ctx: ToolExecCtx, result: ToolOutput): void {
  const meta = ctx.run.meta;
  const batch = batchSnapshots(ctx.toolName, result.metadata);
  if (batch) {
    for (const { filePath, changeSnapshot } of batch) {
      addToMeta(meta, changeSnapshot.beforeContent === undefined ? 'created' : 'modified', filePath);
    }
    return;
  }
  // A failed batch may have committed earlier writes. Never count previews.
  if (ctx.toolName === 'mass_replace') {
    const written = result.metadata?.writtenPaths;
    if (Array.isArray(written)) {
      for (const file of written) {
        if (typeof file === 'string' && file) { addToMeta(ctx.run.meta, 'modified', file); }
      }
    }
    return;
  }
  if (!result.success) {return;}

  const toolName = ctx.toolName;
  const input = ctx.input;

  // Extract file path from common input shapes
  const filePath =
    typeof input['path'] === 'string' ? input['path'] :
    typeof input['file_path'] === 'string' ? input['file_path'] :
    typeof input['filePath'] === 'string' ? input['filePath'] :
    null;

  if (!filePath) {return;}

  if (FILE_READ_TOOLS.has(toolName)) {
    addToMeta(meta, 'read', filePath);
  }

  if (FILE_WRITE_TOOLS.has(toolName)) {
    const outputLower = result.output.toLowerCase();
    if (FILE_CREATE_TOOLS.has(toolName) && outputLower.includes('created')) {
      addToMeta(meta, 'created', filePath);
    } else {
      addToMeta(meta, 'modified', filePath);
    }
  }
}

// ── ObservabilityMiddleware ────────────────────────────────────────────────

export class ObservabilityMiddleware {
  readonly name = 'observability';
  readonly order = 5;
  readonly config = { failPolicy: 'fail-open' as const };

  private _startedAt = 0;
  private _llmStartedAt = 0;
  private _toolStartedAt = new Map<string, number>();
  private _lastIteration = 0;
  private _totalTokens = 0;
  private _iterationToolCalls = 0;

  /** Extra metadata injected before onStart — set by runner after workspace discovery. */
  startMeta?: {
    budget?: { maxTokens: number; softLimitRatio: number; hardLimitRatio: number };
    workspaceTopology?: string[];
    workingDir?: string;
  };

  constructor(
    private readonly agentId: string,
    private readonly parentAgentId: string | undefined,
    private readonly sessionId: string | undefined,
    private readonly onEvent: AgentEventCallback | undefined,
    private readonly getRunTokens?: () => number,
  ) {}

  // ── Lifecycle ──────────────────────────────────────────────────────────

  onStart(ctx: RunContext): void {
    this._startedAt = Date.now();

    // Subscribe to bus — translate infrastructure events to UI AgentEvent stream
    ctx.eventBus.on('public:progress', (d) => {
      this._emit({
        ...makeBase('public:progress', this.agentId, this.parentAgentId, this.sessionId),
        data: d,
      } as AgentEvent);
    });
    ctx.eventBus.on('llm:stream', (d) => {
      this._emit({
        ...makeBase('llm:stream', this.agentId, this.parentAgentId, this.sessionId),
        data: { chunk: d.chunk },
      } as AgentEvent);
    });
    ctx.eventBus.on('llm:end', (d) => {
      const tokensUsed = d.promptTokens !== undefined && d.completionTokens !== undefined
        ? d.promptTokens + d.completionTokens : undefined;
      this._totalTokens += tokensUsed ?? 0;
      this._emit({
        ...makeBase('llm:end', this.agentId, this.parentAgentId, this.sessionId),
        data: {
          model: d.model,
          cachedTokens: d.cachedTokens,
          costUsd: d.costUsd,
          tokensUsed,
          promptTokens: d.promptTokens,
          completionTokens: d.completionTokens,
          durationMs: d.durationMs,
          hasToolCalls: d.hasToolCalls,
          toolCallCount: d.toolCallCount ?? 0,
          stopReason: d.stopReason,
          content: typeof d.content === 'string' ? d.content : undefined,
        },
      } as AgentEvent);
    });

    ctx.eventBus.on('tool:end', (d) => {
      this._emit({
        ...makeBase('tool:end', this.agentId, this.parentAgentId, this.sessionId),
        toolCallId: d.toolCallId,
        data: {
          toolName: d.toolName,
          success: d.success,
          durationMs: d.durationMs,
          outputLength: d.outputLength,
          output: d.output,
          metadata: d.metadata,
        },
      } as AgentEvent);
    });

    ctx.eventBus.on('middleware:event', (d) => {
      this._emit({
        ...makeBase('middleware:decision' as AgentEvent['type'], this.agentId, this.parentAgentId, this.sessionId),
        data: {
          middleware: d.name,
          decision: d.event,
          details: d.data,
        },
      } as AgentEvent);
    });

    ctx.eventBus.on('llm:debug', (d) => {
      if (!ctx.debug) { return; }
      this._emit({
        ...makeBase('llm:debug' as AgentEvent['type'], this.agentId, this.parentAgentId, this.sessionId),
        data: d,
      } as AgentEvent);
    });

    // agent:start goes directly to onEvent (lifecycle — not via bus)
    const event: AgentStartEvent = {
      ...makeBase('agent:start', this.agentId, this.parentAgentId, this.sessionId),
      data: {
        task: (ctx as unknown as { task?: string }).task ?? '',
        tier: ctx.tier,
        maxIterations: ctx.maxIterations,
        toolCount: ctx.tools.length,
        budget: this.startMeta?.budget,
        workspaceTopology: this.startMeta?.workspaceTopology,
        workingDir: this.startMeta?.workingDir,
      },
    } as AgentStartEvent;
    this._emit(event);
  }

  onStop(
    ctx: RunContext,
    reason: string,
    meta?: { reasonCode?: string; errorEnvelope?: import('@kb-labs/sdk').ErrorEnvelope },
  ): void {
    const filesCreated = ctx.meta.get<string[]>('files', 'created') ?? [];
    const filesModified = ctx.meta.get<string[]>('files', 'modified') ?? [];
    const finalAnswer = ctx.meta.get<string>('agent', 'finalAnswer') ?? '';
    const stopReason = meta?.reasonCode ?? reason;
    const success = ctx.meta.get<boolean>('agent', 'success') ?? (stopReason === 'report_complete' || stopReason === 'no_tool_calls');
    const changeVerification = ctx.meta.get<AgentEndEvent['data']['changeVerification']>('agent', 'changeVerification');
    const isQuotaExceeded = stopReason === 'quota_exceeded';
    const event: AgentEndEvent = {
      ...makeBase('agent:end', this.agentId, this.parentAgentId, this.sessionId),
      data: {
        success,
        summary: finalAnswer,
        ...(changeVerification ? { changeVerification } : {}),
        iterations: ctx.meta.get<number>('agent', 'iterations') ?? this._lastIteration,
        tokensUsed: this.getRunTokens?.() ?? this._totalTokens,
        durationMs: Date.now() - this._startedAt,
        filesCreated,
        filesModified,
        stopReason,
        ...(meta?.errorEnvelope ? { errorEnvelope: meta.errorEnvelope } : {}),
        ...(isQuotaExceeded ? { resumable: true } : {}),
      },
    } as AgentEndEvent;
    this._emit(event);
  }

  // ── Iteration hooks ────────────────────────────────────────────────────

  beforeIteration(ctx: RunContext): 'continue' {
    this._iterationToolCalls = 0;
    const event: IterationStartEvent = {
      ...makeBase('iteration:start', this.agentId, this.parentAgentId, this.sessionId),
      data: {
        iteration: ctx.iteration,
        maxIterations: ctx.maxIterations,
      },
    } as IterationStartEvent;
    this._emit(event);
    return 'continue';
  }

  afterIteration(ctx: RunContext): void {
    this._lastIteration = ctx.iteration;
    const event: IterationEndEvent = {
      ...makeBase('iteration:end', this.agentId, this.parentAgentId, this.sessionId),
      data: {
        iteration: ctx.iteration,
        hadToolCalls: this._iterationToolCalls > 0,
        toolCallCount: this._iterationToolCalls,
        cumulativeTokens: this.getRunTokens?.() ?? this._totalTokens,
      },
    } as IterationEndEvent;
    this._emit(event);
  }

  // ── LLM hooks — emit to bus; also emit llm:start directly for CLI ──────

  beforeLLMCall(ctx: LLMCtx): undefined {
    this._llmStartedAt = Date.now();
    const sysMsg = ctx.messages.find(m => m.role === 'system');
    const systemPromptChars = typeof sysMsg?.content === 'string' ? sysMsg.content.length : 0;

    ctx.run.eventBus.emit('llm:start', {
      iteration: ctx.run.iteration,
      messageCount: ctx.messages.length,
      toolCount: ctx.tools.length,
      systemPromptChars,
    });

    // Also emit llm:start directly to onEvent for CLI spinner
    const event: LLMStartEvent = {
      ...makeBase('llm:start', this.agentId, this.parentAgentId, this.sessionId),
      data: {
        tier: ctx.run.tier,
        iteration: ctx.run.iteration,
        messageCount: ctx.messages.length,
        toolCount: ctx.tools.length,
        systemPromptChars,
      },
    } as LLMStartEvent;
    this._emit(event);

    return undefined;
  }

  afterLLMCall(ctx: LLMCtx, result: LLMCallResult): void {
    const durationMs = Date.now() - this._llmStartedAt;
    ctx.run.eventBus.emit('llm:end', {
      model: result.model,
      cachedTokens: result.usage?.cachedTokens,
      costUsd: result.usage?.costUsd,
      iteration: ctx.run.iteration,
      promptTokens: result.usage?.promptTokens,
      completionTokens: result.usage?.completionTokens,
      stopReason: result.stopReason ?? 'unknown',
      hasToolCalls: (result.toolCalls?.length ?? 0) > 0,
      toolCallCount: result.toolCalls?.length ?? 0,
      durationMs,
      content: result.content,
    });

    if (!ctx.run.debug) { return; }
    // afterLLMCall receives the effective, filtered request.
    ctx.run.eventBus.emit('llm:debug', {
      iteration: ctx.run.iteration,
      systemPrompt: ctx.messages.find(m => m.role === 'system')?.content ?? '',
      messages: ctx.messages.map(m => ({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      })),
      responseContent: result.content,
    });
  }

  // ── Tool hooks — emit to bus; also emit tool:start directly for CLI ────

  beforeToolExec(ctx: ToolExecCtx): 'execute' {
    this._iterationToolCalls++;
    this._toolStartedAt.set(ctx.toolCallId, Date.now());

    const data = {
      toolName: ctx.toolName,
      input: ctx.toolName === 'fs_write' && Array.isArray(ctx.input.additionalFiles)
        ? { path: ctx.input.path }
        : ctx.input,
      ...(ctx.mcpServerId ? { metadata: { mcpServerId: ctx.mcpServerId, mcpOperation: ctx.mcpOperation } } : {}),
    };
    ctx.run.eventBus.emit('tool:start', {
      iteration: ctx.run.iteration,
      toolCallId: ctx.toolCallId,
      ...data,
    });

    // Also emit tool:start directly to onEvent for CLI rendering
    this._emit({
      ...makeBase('tool:start', this.agentId, this.parentAgentId, this.sessionId),
      toolCallId: ctx.toolCallId,
      data,
    } as AgentEvent);

    return 'execute';
  }

  afterToolExec(ctx: ToolExecCtx, result: ToolOutput): void {
    // Track file operations in meta
    trackFilesInMeta(ctx, result);

    const durationMs = Date.now() - (this._toolStartedAt.get(ctx.toolCallId) ?? Date.now());
    this._toolStartedAt.delete(ctx.toolCallId);

    ctx.run.eventBus.emit('tool:end', {
      iteration: ctx.run.iteration,
      toolCallId: ctx.toolCallId,
      toolName: ctx.toolName,
      success: result.success,
      durationMs,
      outputLength: result.output.length,
      output: result.output,
      metadata: batchSnapshots(ctx.toolName, result.metadata) ? undefined : result.metadata,
    });
    // tool:end UI event is delivered via bus subscription in onStart
  }

  // ── Private ────────────────────────────────────────────────────────────

  private _emit(event: AgentEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // fail-open: swallow errors from event callback
    }
  }
}
