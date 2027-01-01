import { describe, expect, it, vi } from 'vitest';
import {
  ErrorEnvelopeError,
  createQuotaExceededEnvelope,
  type CallerQuotaStatus,
  type QuotaExceededDetails,
} from '@kb-labs/sdk';
import { ExecutionLoop, type LoopContext } from '../core/execution/loop.js';
import { LinearExecutionLoop } from '../core/execution/linear-execution-loop.js';
import { MiddlewarePipeline } from '../core/middleware/pipeline.js';
import { ObservabilityMiddleware } from '../core/middleware/builtin/observability-middleware.js';
import { TurnAssembler } from '../core/planning/turn-assembler.js';
import { createAgentActivityPublisher } from '../activity/agent-activity.js';
import { settleRunTerminal } from '../rest/settle-run.js';
import { sessionTransport } from '../rest/session-transport.js';
import { DEFAULT_FEATURE_FLAGS, StopPriority, type AgentEndEvent } from '../contracts/index.js';
import { createRunContext } from '../core/core/run-context.js';
import type { AgentMiddleware, LoopContext as SdkLoopContext, RunContext } from '../sdk/index.js';

function makeQuotaDetails(overrides: Partial<QuotaExceededDetails> = {}): QuotaExceededDetails {
  return {
    scopeType: 'project',
    scopeId: 'proj-42',
    resource: 'llm',
    metric: 'llm.tokens',
    window: 'day',
    effectiveLimit: '10000',
    settled: '10000',
    held: '0',
    available: '0',
    resetsAt: '2027-01-02T00:00:00.000Z',
    parentHealth: 'healthy',
    retryable: false,
    recoveryActions: ['request_boost'],
    ...overrides,
  };
}

function makeTestRunContext(): RunContext {
  const controller = new AbortController();
  const { run } = createRunContext({
    config: {
      maxIterations: 5,
      workingDir: '/tmp/test',
      temperature: 0,
      tier: 'medium',
      enableEscalation: false,
      responseMode: 'auto',
    },
    tier: 'medium',
    tools: [],
    abortController: controller,
    requestId: 'req-quota-test',
    sessionId: 'sess-quota-test',
  });
  return run;
}

describe('Quota hooks, ExecutionLoop, resumability metadata, and safe terminal settlement', () => {
  it('invokes MiddlewarePipeline onApproachingQuota, onQuotaExceeded, and onStop meta', async () => {
    const calls: string[] = [];
    const onStopArgs: unknown[][] = [];
    const onQuotaArgs: unknown[][] = [];
    const onApproachingArgs: unknown[][] = [];

    const first: AgentMiddleware = {
      name: 'first',
      order: 10,
      onApproachingQuota(_ctx, status) {
        calls.push('first:approaching');
        onApproachingArgs.push([status]);
      },
      onQuotaExceeded(_ctx, quota) {
        calls.push('first:exceeded');
        onQuotaArgs.push([quota]);
      },
      onStop(_ctx, reason, meta) {
        calls.push('first:stop');
        onStopArgs.push([reason, meta]);
      },
    };
    const second: AgentMiddleware = {
      name: 'second',
      order: 20,
      onApproachingQuota() {
        calls.push('second:approaching');
      },
      onQuotaExceeded() {
        calls.push('second:exceeded');
      },
      onStop() {
        calls.push('second:stop');
      },
    };

    const pipeline = new MiddlewarePipeline([second, first], {
      featureFlags: DEFAULT_FEATURE_FLAGS,
    });
    const run = makeTestRunContext();
    const details = makeQuotaDetails();
    const envelope = createQuotaExceededEnvelope(details, { message: 'Token limit reached' });
    const status: CallerQuotaStatus = {
      items: [
        {
          scopeType: 'project',
          scopeId: 'proj-42',
          resource: 'llm',
          metric: 'llm.tokens',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '1000',
          settled: '850',
          held: '0',
          available: '150',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 85,
          resetsAt: '2027-01-02T00:00:00.000Z',
        },
      ],
      parentHealth: 'healthy',
      evaluatedAtMs: 1_700_000_000_000,
    };

    await pipeline.onApproachingQuota(run, status);
    await pipeline.onQuotaExceeded(run, { ...details, envelope });
    await pipeline.onStop(run, 'quota_exceeded', {
      reasonCode: 'quota_exceeded',
      errorEnvelope: envelope,
    });

    expect(calls).toEqual([
      'first:approaching',
      'second:approaching',
      'second:exceeded',
      'first:exceeded',
      'second:stop',
      'first:stop',
    ]);
    expect(onApproachingArgs[0]?.[0]).toBe(status);
    expect(onQuotaArgs[0]?.[0]).toMatchObject({ resource: 'llm', metric: 'llm.tokens', envelope });
    expect(onStopArgs[0]).toEqual([
      'quota_exceeded',
      { reasonCode: 'quota_exceeded', errorEnvelope: envelope },
    ]);
  });

  it('stops ExecutionLoop with quota_exceeded + errorEnvelope instead of iteration_error', async () => {
    const details = makeQuotaDetails();
    const envelope = createQuotaExceededEnvelope(details, {
      message: 'Project LLM token quota exceeded',
    });
    const onStop = vi.fn();
    const onQuotaExceeded = vi.fn();
    const buildResult = vi.fn(async (answer: string, _ctx: unknown, reasonCode: string, meta?: unknown) => ({
      answer,
      reasonCode,
      meta,
    }));

    const loopCtx: LoopContext<{
      answer: string;
      reasonCode: string;
      meta?: unknown;
      stopReasonCode?: string;
      errorEnvelope?: unknown;
      resumable?: boolean;
    }> = {
      maxIterations: 3,
      callLLM: vi.fn(async () => {
        throw new ErrorEnvelopeError(envelope);
      }),
      executeTools: vi.fn(async () => []),
      buildResult,
      isAborted: () => false,
      extractReportAnswer: () => undefined,
      detectLoop: () => undefined,
      evaluateEscalation: () => null,
      checkHardTokenLimit: () => undefined,
      extendBudget: (ctx) => ctx.maxIterations,
      onStop,
      onQuotaExceeded,
    };

    const outcome = await new ExecutionLoop(loopCtx).run();
    expect(outcome.outcome).toBe('complete');
    if (outcome.outcome !== 'complete') { return; }

    expect(outcome.result.reasonCode).toBe('quota_exceeded');
    expect(outcome.result.reasonCode).not.toBe('iteration_error');
    expect(outcome.result.stopReasonCode).toBe('quota_exceeded');
    expect(outcome.result.errorEnvelope).toEqual(envelope);
    expect(outcome.result.resumable).toBe(true);
    expect(onQuotaExceeded).toHaveBeenCalledTimes(1);
    expect(onQuotaExceeded).toHaveBeenCalledWith(
      expect.objectContaining({ resource: 'llm', metric: 'llm.tokens', envelope }),
      expect.objectContaining({ iteration: 1 }),
    );
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: StopPriority.QUOTA_EXCEEDED,
        reasonCode: 'quota_exceeded',
        errorEnvelope: envelope,
      }),
      expect.objectContaining({ iteration: 1 }),
    );
    expect(buildResult).toHaveBeenCalledWith(
      envelope.message,
      expect.objectContaining({ iteration: 1, isLastIteration: true }),
      'quota_exceeded',
      { errorEnvelope: envelope, resumable: true },
    );
  });

  it('keeps iteration_error fallback for non-quota errors in ExecutionLoop', async () => {
    const loopCtx: LoopContext<{ answer: string; reasonCode: string }> = {
      maxIterations: 2,
      callLLM: vi.fn(async () => {
        throw new Error('transient socket hangup');
      }),
      executeTools: vi.fn(async () => []),
      buildResult: async (answer, _ctx, reasonCode) => ({ answer, reasonCode }),
      isAborted: () => false,
      extractReportAnswer: () => undefined,
      detectLoop: () => undefined,
      evaluateEscalation: () => null,
      checkHardTokenLimit: () => undefined,
      extendBudget: (ctx) => ctx.maxIterations,
    };

    const outcome = await new ExecutionLoop(loopCtx).run();
    expect(outcome.outcome).toBe('complete');
    if (outcome.outcome === 'complete') {
      expect(outcome.result.reasonCode).toBe('iteration_error');
    }
  });

  it('deduplicates onApproachingQuota per (resource, metric) in ExecutionLoop', async () => {
    const statusLlm85: CallerQuotaStatus = {
      items: [
        {
          scopeType: 'project',
          scopeId: 'proj-42',
          resource: 'llm',
          metric: 'llm.tokens',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '1000',
          settled: '850',
          held: '0',
          available: '150',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 85,
          resetsAt: '2027-01-02T00:00:00.000Z',
        },
      ],
      parentHealth: 'approaching',
      evaluatedAtMs: 1_700_000_000_000,
    };
    const statusStorage82: CallerQuotaStatus = {
      items: [
        ...statusLlm85.items,
        {
          scopeType: 'project',
          scopeId: 'proj-42',
          resource: 'storage',
          metric: 'storage.stored_bytes',
          window: 'gauge',
          mode: 'hard',
          effectiveLimit: '1000',
          settled: '820',
          held: '0',
          available: '180',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 82,
          resetsAt: '2027-01-02T00:00:00.000Z',
        },
      ],
      parentHealth: 'approaching',
      evaluatedAtMs: 1_700_000_001_000,
    };

    let pollCount = 0;
    const onApproachingQuota = vi.fn();
    const callLLM = vi.fn(async (ctx: { iteration: number }) => {
      if (ctx.iteration < 3) {
        return {
          content: 'working',
          toolCalls: [{ id: `tc-${ctx.iteration}`, name: 'fs_read', input: { path: `f-${ctx.iteration}.ts` } }],
        };
      }
      return { content: 'done', toolCalls: [] };
    });

    const loopCtx: LoopContext<{ answer: string; reasonCode: string }> = {
      maxIterations: 4,
      callLLM,
      executeTools: async () => [{ toolCallId: 'tc', output: 'ok' }],
      buildResult: async (answer, _ctx, reasonCode) => ({ answer, reasonCode }),
      isAborted: () => false,
      extractReportAnswer: () => undefined,
      detectLoop: () => undefined,
      evaluateEscalation: () => null,
      checkHardTokenLimit: () => undefined,
      extendBudget: (ctx) => ctx.maxIterations,
      getQuotaStatus: async () => {
        pollCount += 1;
        // First 4 polls only llm >= 80%; later polls also storage >= 80%.
        return pollCount <= 4 ? statusLlm85 : statusStorage82;
      },
      onApproachingQuota,
    };

    const outcome = await new ExecutionLoop(loopCtx).run();
    expect(outcome.outcome).toBe('complete');
    // Fired once for llm:llm.tokens and once for storage:storage.stored_bytes.
    expect(onApproachingQuota).toHaveBeenCalledTimes(2);
    expect(onApproachingQuota.mock.calls[0]?.[0]).toBe(statusLlm85);
    expect(onApproachingQuota.mock.calls[1]?.[0]).toBe(statusStorage82);
  });

  it('handles KB_QUOTA_EXCEEDED in LinearExecutionLoop for both LLM and tool failures', async () => {
    const details = makeQuotaDetails();
    const envelope = createQuotaExceededEnvelope(details, { message: 'Quota hit in LLM call' });
    const run1 = makeTestRunContext();

    const llmFailCtx: SdkLoopContext = {
      run: run1,
      appendMessage: () => {},
      callLLM: async () => {
        throw new ErrorEnvelopeError(envelope);
      },
      executeTools: async () => [],
      evaluateRun: async () => null,
      beforeIteration: async () => 'continue',
      afterIteration: async () => {},
    };

    const res1 = await new LinearExecutionLoop().run(llmFailCtx);
    expect(res1.outcome).toBe('complete');
    if (res1.outcome === 'complete') {
      expect(res1.result.reasonCode).toBe('quota_exceeded');
      expect(res1.result.success).toBe(false);
      expect(res1.result.metadata?.['errorEnvelope']).toEqual(envelope);
      expect(res1.result.metadata?.['resumable']).toBe(true);
    }
    expect(run1.meta.get('quota', 'errorEnvelope')).toEqual(envelope);

    const storageEnvelope = createQuotaExceededEnvelope(
      makeQuotaDetails({ resource: 'storage', metric: 'storage.stored_bytes', window: 'gauge' }),
      { message: 'Storage full during tool call' },
    );
    const run2 = makeTestRunContext();
    const toolFailCtx: SdkLoopContext = {
      run: run2,
      appendMessage: () => {},
      callLLM: async () => ({
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'fs_write', input: { path: 'a.txt' } }],
      }),
      executeTools: async () => {
        throw storageEnvelope;
      },
      evaluateRun: async () => null,
      beforeIteration: async () => 'continue',
      afterIteration: async () => {},
    };

    const res2 = await new LinearExecutionLoop().run(toolFailCtx);
    expect(res2.outcome).toBe('complete');
    if (res2.outcome === 'complete') {
      expect(res2.result.reasonCode).toBe('quota_exceeded');
      expect(res2.result.metadata?.['errorEnvelope']).toEqual(storageEnvelope);
      expect(res2.result.metadata?.['resumable']).toBe(true);
    }
  });

  it('records stopReasonCode, errorEnvelope, and resumable: true in turn metadata', () => {
    const details = makeQuotaDetails();
    const envelope = createQuotaExceededEnvelope(details, { message: 'Paused for quota boost' });
    const events: AgentEndEvent[] = [];

    const obs = new ObservabilityMiddleware('agent-1', undefined, 'sess-1', (event) => {
      if (event.type === 'agent:end') {
        events.push(event);
      }
    });
    const run = makeTestRunContext();
    obs.onStart(run);
    obs.onStop(run, 'quota_exceeded', {
      reasonCode: 'quota_exceeded',
      errorEnvelope: envelope,
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.data.stopReason).toBe('quota_exceeded');
    expect(events[0]!.data.errorEnvelope).toEqual(envelope);
    expect(events[0]!.data.resumable).toBe(true);

    const assembler = new TurnAssembler();
    const turn = assembler.processEvent(events[0]!);
    expect(turn).not.toBeNull();
    expect(turn?.status).toBe('failed');
    expect(turn?.metadata.stopReasonCode).toBe('quota_exceeded');
    expect(turn?.metadata.errorEnvelope).toEqual(envelope);
    expect(turn?.metadata.resumable).toBe(true);
    expect(turn?.error?.code).toBe('KB_QUOTA_EXCEEDED');
  });

  it('settles run safely with tracePersisted: false when storage.stored_bytes is 100% (S-486.15)', async () => {
    const storageEnvelope = createQuotaExceededEnvelope(
      makeQuotaDetails({ resource: 'storage', metric: 'storage.stored_bytes', window: 'gauge' }),
      { message: 'Storage quota exceeded' },
    );
    const llmEnvelope = createQuotaExceededEnvelope(
      makeQuotaDetails(),
      { message: 'LLM quota exceeded' },
    );

    const activityUpdates: Array<Record<string, unknown>> = [];
    const activityPublisher = createAgentActivityPublisher(
      {
        async create() {
          return { id: 'act-1', version: 1 };
        },
        async update(input) {
          activityUpdates.push(input.patch as Record<string, unknown>);
          return { id: input.id, version: input.expectedVersion + 1 };
        },
      },
      'run-s486-15',
    );
    await activityPublisher.start('sess-1');

    const updateStatus = vi.fn(async () => {});
    const finishRun = vi.fn(async () => {});
    const publishCompleted = vi.fn(async () => {});
    const warn = vi.fn();
    const error = vi.fn();

    const settled = await settleRunTerminal({
      runId: 'run-s486-15',
      sessionId: 'sess-1',
      cwd: '/tmp/project',
      success: false,
      stopped: false,
      summary: llmEnvelope.message,
      error: llmEnvelope.message,
      durationMs: 123,
      detailedTrace: [{ type: 'llm_call' }],
      fileChanges: [
        {
          changeId: 'c1',
          filePath: 'a.ts',
          operation: 'write',
          timestamp: '2027-01-01T00:00:00.000Z',
          isNew: false,
          sizeAfter: 42,
        },
      ],
      stopReasonCode: 'quota_exceeded',
      errorEnvelope: llmEnvelope,
      resumable: true,
      traceWriter: {
        async finalize() {
          throw new ErrorEnvelopeError(storageEnvelope);
        },
      },
      sessionManager: {
        async storeTraceArtifacts() {
          throw new ErrorEnvelopeError(storageEnvelope);
        },
        async attachFileChangesToTurn() {
          throw new ErrorEnvelopeError(storageEnvelope);
        },
        async attachRunOutcomeToTurn() {
          throw new ErrorEnvelopeError(storageEnvelope);
        },
      },
      activityPublisher,
      runManager: { updateStatus },
      sessionControls: { finishRun },
      publishCompleted,
      getCurrentSessionSeq: async () => 7,
      logger: { warn, error },
    });

    expect(settled).toEqual({ terminalStatus: 'failed', tracePersisted: false });
    expect(warn).toHaveBeenCalled();
    expect(activityUpdates).toContainEqual(
      expect.objectContaining({
        status: 'paused',
        outcome: 'quota_exceeded',
        summary: expect.stringContaining('resumable'),
      }),
    );
    expect(updateStatus).toHaveBeenCalledWith(
      'run-s486-15',
      'failed',
      expect.objectContaining({
        stopReasonCode: 'quota_exceeded',
        errorEnvelope: llmEnvelope,
        resumable: true,
        tracePersisted: false,
      }),
    );
    expect(publishCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'run:completed',
        runId: 'run-s486-15',
        success: false,
        stopReasonCode: 'quota_exceeded',
        errorEnvelope: llmEnvelope,
        resumable: true,
        tracePersisted: false,
        seq: 7,
      }),
    );
    expect(finishRun).toHaveBeenCalledWith('/tmp/project', 'sess-1', 'run-s486-15', 'failed');
  });

  it('P2-10: still finishes terminal cleanup when activityPublisher or updateStatus throws quota errors', async () => {
    const quotaEnvelope = createQuotaExceededEnvelope(
      makeQuotaDetails({ resource: 'storage', metric: 'storage.stored_bytes', window: 'gauge' }),
      { message: 'Storage full' },
    );
    const warn = vi.fn();
    const error = vi.fn();
    const publishCompleted = vi.fn(async () => {});
    const finishRun = vi.fn(async () => {});

    const settled = await settleRunTerminal({
      runId: 'run-p2-10',
      sessionId: 'sess-1',
      cwd: '/tmp/project',
      success: false,
      stopped: false,
      summary: 'Quota exceeded',
      durationMs: 42,
      detailedTrace: [],
      stopReasonCode: 'quota_exceeded',
      errorEnvelope: quotaEnvelope,
      resumable: true,
      traceWriter: {},
      sessionManager: {
        async storeTraceArtifacts() {},
        async attachFileChangesToTurn() {},
        async attachRunOutcomeToTurn() {},
      },
      activityPublisher: {
        async pause() {
          throw new ErrorEnvelopeError(quotaEnvelope);
        },
        async finish() {
          throw new ErrorEnvelopeError(quotaEnvelope);
        },
      },
      runManager: {
        async updateStatus() {
          throw new ErrorEnvelopeError(quotaEnvelope);
        },
      },
      sessionControls: { finishRun },
      publishCompleted,
      getCurrentSessionSeq: async () => 9,
      logger: { warn, error },
    });

    expect(settled.terminalStatus).toBe('failed');
    expect(warn).toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    expect(publishCompleted).toHaveBeenCalledTimes(1);
    expect(finishRun).toHaveBeenCalledWith('/tmp/project', 'sess-1', 'run-p2-10', 'failed');
  });

  it('detaches shared sibling references in SessionTransport.publish so strict IPC serialization succeeds', async () => {
    const sharedEnvelope = createQuotaExceededEnvelope(
      makeQuotaDetails(),
      { message: 'Quota exceeded' },
    );
    const received: Array<Record<string, unknown>> = [];
    const fakeBus = {
      async publish(_topic: string, event: unknown) {
        // Mirror core-platform serializer's repeated-reference rejection guard.
        const seen = new WeakSet<object>();
        const walk = (value: unknown): void => {
          if (typeof value !== 'object' || value === null) { return; }
          if (seen.has(value)) { throw new Error('Circular reference detected'); }
          seen.add(value);
          for (const child of Object.values(value)) { walk(child); }
        };
        walk(event);
        received.push(event as Record<string, unknown>);
      },
      subscribe: () => () => {},
    } as unknown as Parameters<typeof sessionTransport>[0];

    await sessionTransport(fakeBus).publish('/tmp/project', 'sess-shared', {
      kind: 'run:completed',
      runId: 'run-shared',
      success: false,
      summary: 'Quota exceeded',
      durationMs: 12,
      seq: 3,
      stopReasonCode: 'quota_exceeded',
      errorEnvelope: sharedEnvelope,
      resumable: true,
      turn: {
        id: 'turn-1',
        type: 'assistant',
        sequence: 2,
        startedAt: '2027-01-01T00:00:00.000Z',
        completedAt: '2027-01-01T00:00:01.000Z',
        status: 'failed',
        steps: [],
        metadata: {
          agentId: 'agent-1',
          errorEnvelope: sharedEnvelope,
        },
      },
    });

    expect(received).toHaveLength(1);
    const publishedTurn = received[0]!['turn'] as { metadata: { errorEnvelope: unknown } };
    expect(publishedTurn.metadata.errorEnvelope).toEqual(received[0]!['errorEnvelope']);
    expect(publishedTurn.metadata.errorEnvelope).not.toBe(received[0]!['errorEnvelope']);
  });
});
