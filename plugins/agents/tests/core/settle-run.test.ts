import { describe, expect, it, vi } from 'vitest';
import { beforeValidation, settleRun } from '../../src/core/execution/settle-run.js';
import type { AgentConfig, AgentEvent, TaskResult } from '../../src/contracts/index.js';
import type { RuntimeEngine, RunCompletionResult } from '../../src/runtime/index.js';
import type { ResultMapper, RuntimeProfile } from '../../src/sdk/index.js';

function makeResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    success: true,
    summary: 'Done',
    filesCreated: ['a.ts'],
    filesModified: ['b.ts'],
    filesRead: ['c.ts'],
    iterations: 2,
    tokensUsed: 100,
    metrics: { stopReasonCode: 'completed' },
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    workingDir: '/tmp/work',
    maxIterations: 10,
    temperature: 0,
    sessionId: 'sess-1',
    mode: { mode: 'execute' },
    ...overrides,
  };
}

function makeCompletion(overrides: Partial<RunCompletionResult> = {}): RunCompletionResult {
  return {
    persisted: true,
    validationResults: [{ verdict: 'allow', rationale: 'ok' }],
    artifactResults: [],
    blockedByPolicy: false,
    ...overrides,
  };
}

function makeRuntime(options: {
  profile?: Partial<RuntimeProfile> | null;
  waitForEvidence?: () => Promise<void>;
  completeRun?: () => Promise<RunCompletionResult>;
} = {}): RuntimeEngine {
  const runtime = {
    waitForEvidence: vi.fn(options.waitForEvidence ?? (async () => undefined)),
    getActiveProfile: vi.fn(() => options.profile ?? null),
    getKernel: vi.fn(() => null),
    completeRun: vi.fn(options.completeRun ?? (async () => makeCompletion())),
  };
  return runtime as unknown as RuntimeEngine;
}

describe('beforeValidation', () => {
  const base = { timestamp: '2026-01-01T00:00:00.000Z' };

  it('drops streaming and debug llm events', () => {
    const stream: AgentEvent = { ...base, type: 'llm:stream', data: { chunk: 'secret' } };
    const chunk: AgentEvent = { ...base, type: 'llm:chunk', data: { chunk: 'secret', index: 0 } };
    const debug: AgentEvent = { ...base, type: 'llm:debug', data: { phase: 'request', model: 'm' } as never };

    expect(beforeValidation(stream)).toBeUndefined();
    expect(beforeValidation(chunk)).toBeUndefined();
    expect(beforeValidation(debug)).toBeUndefined();
  });

  it('strips draft content from llm:end while keeping counters', () => {
    const event: AgentEvent = {
      ...base,
      type: 'llm:end',
      data: { durationMs: 50, hasToolCalls: false, tokensUsed: 42, content: 'draft answer' },
    };

    expect(beforeValidation(event)).toEqual({
      ...event,
      data: { durationMs: 50, hasToolCalls: false, tokensUsed: 42, content: undefined },
    });
  });

  it('redacts report tool inputs and outputs while leaving other tools untouched', () => {
    const reportStart: AgentEvent = {
      ...base,
      type: 'tool:start',
      data: { toolName: 'report', input: { answer: 'draft' } } as AgentEvent['data'],
    };
    const reportEnd: AgentEvent = {
      ...base,
      type: 'tool:end',
      data: { toolName: 'report', success: true, output: 'draft', metadata: { raw: 1 } } as AgentEvent['data'],
    };
    const otherStart: AgentEvent = {
      ...base,
      type: 'tool:start',
      data: { toolName: 'fs_read', input: { path: 'a.ts' } } as AgentEvent['data'],
    };
    const otherEnd: AgentEvent = {
      ...base,
      type: 'tool:end',
      data: { toolName: 'fs_read', success: true, output: 'file text', metadata: { lines: 1 } } as AgentEvent['data'],
    };

    expect(beforeValidation(reportStart)).toEqual({
      ...reportStart,
      data: { toolName: 'report', input: {} },
    });
    expect(beforeValidation(reportEnd)).toEqual({
      ...reportEnd,
      data: { toolName: 'report', success: true, output: undefined, metadata: undefined },
    });
    expect(beforeValidation(otherStart)).toBe(otherStart);
    expect(beforeValidation(otherEnd)).toBe(otherEnd);
  });

  it('passes unrelated events through unchanged', () => {
    const iter: AgentEvent = { ...base, type: 'iteration:start', data: { iteration: 1, maxIterations: 5 } };
    expect(beforeValidation(iter)).toBe(iter);
  });
});

describe('settleRun', () => {
  it('fails with abort_signal when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const settled = await settleRun(null, makeResult(), makeConfig(), 'task', 'run-1', controller.signal);

    expect(settled.success).toBe(false);
    expect(settled.error).toBe('Execution aborted');
    expect(settled.metrics?.stopReasonCode).toBe('abort_signal');
  });

  it('fails when changeVerification is failed or pending', async () => {
    const controller = new AbortController();
    for (const status of ['failed', 'pending'] as const) {
      const settled = await settleRun(
        null,
        makeResult({ changeVerification: { status, tool: 'verify_go' } }),
        makeConfig(),
        'task',
        'run-1',
        controller.signal,
      );
      expect(settled.success).toBe(false);
      expect(settled.error).toBe('Required verification did not pass.');
      expect(settled.metrics?.stopReasonCode).toBe('report_incomplete');
    }
  });

  it('fails when a successful result has an empty summary', async () => {
    const settled = await settleRun(
      null,
      makeResult({ summary: '   ' }),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.error).toBe('Missing final answer.');
    expect(settled.metrics?.stopReasonCode).toBe('error');
  });

  it('returns initial result directly when runtime or sessionId is absent', async () => {
    const initial = makeResult();
    const signal = new AbortController().signal;

    expect(await settleRun(null, initial, makeConfig(), 'task', 'run-1', signal)).toBe(initial);
    expect(await settleRun(makeRuntime(), initial, makeConfig({ sessionId: undefined }), 'task', 'run-1', signal)).toBe(initial);
  });

  it('applies result mappers, preserves changeVerification, and merges metadata', async () => {
    const mapper: ResultMapper = {
      id: 'narrow-success',
      map: () => ({
        summary: 'Mapped summary',
        runtimeMetadata: { checked: true },
        taskResult: {
          success: false,
          changeVerification: { status: 'passed', tool: 'spoofed' },
          metrics: { extra: 7 },
        },
      }),
    };
    const runtime = makeRuntime({
      profile: { id: 'p', mode: 'execute', resultMappers: [mapper] },
    });
    const initial = makeResult({ changeVerification: { status: 'unverified' } });
    const metadata: Record<string, unknown> = {};

    const settled = await settleRun(
      runtime,
      initial,
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
      metadata,
    );

    expect(settled.success).toBe(false);
    expect(settled.summary).toBe('Mapped summary');
    expect(settled.changeVerification).toEqual({ status: 'unverified' });
    expect(settled.metrics?.extra).toBe(7);
    expect(settled.metrics?.stopReasonCode).toBe('error');
    expect(metadata).toEqual({ checked: true });
    expect(runtime.completeRun).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'sess-1',
      runId: 'run-1',
      summary: 'Mapped summary',
      metadata: { checked: true },
    }));
  });

  it('does not allow a mapper to turn a failed result into a success', async () => {
    const mapper: ResultMapper = {
      id: 'try-upgrade',
      map: () => ({ taskResult: { success: true } }),
    };
    const runtime = makeRuntime({
      profile: { id: 'p', mode: 'execute', resultMappers: [mapper] },
    });

    const settled = await settleRun(
      runtime,
      makeResult({ success: false, summary: 'Earlier failure' }),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.summary).toBe('Earlier failure');
  });

  it('replaces summary and rationale when completion is blocked by policy', async () => {
    const runtime = makeRuntime({
      completeRun: async () => makeCompletion({
        blockedByPolicy: true,
        validationResults: [{ verdict: 'block', rationale: 'Contains private draft' }],
      }),
    });

    const settled = await settleRun(
      runtime,
      makeResult({ summary: 'Secret draft' }),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.summary).toBe('Required output validation did not pass.');
    expect(settled.metrics?.stopReasonCode).toBe('error');
    expect(settled.metrics?.runtimeCompletion).toEqual({
      persisted: true,
      artifactResults: [],
      blockedByPolicy: true,
      validationResults: [{ verdict: 'block', rationale: 'Required output validation did not pass.' }],
    });
  });

  it('fails with a safe stage-specific message when a mapper throws', async () => {
    const mapper: ResultMapper = {
      id: 'throws',
      map: () => {
        throw new Error('leaky draft text');
      },
    };
    const runtime = makeRuntime({
      profile: { id: 'p', mode: 'execute', resultMappers: [mapper] },
    });

    const settled = await settleRun(
      runtime,
      makeResult(),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.error).toBe('Could not complete result mapping. Check the active runtime profile and session storage.');
    expect(settled.summary).not.toContain('leaky draft text');
  });

  it('fails with output validation stage message when completeRun throws', async () => {
    const runtime = makeRuntime({
      completeRun: async () => {
        throw new Error('disk full /private/path');
      },
    });

    const settled = await settleRun(
      runtime,
      makeResult(),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.error).toBe('Could not complete output validation or persistence. Check the active runtime profile and session storage.');
  });

  it('returns abort_signal if signal aborts during completeRun', async () => {
    const controller = new AbortController();
    const runtime = makeRuntime({
      completeRun: async () => {
        controller.abort();
        return makeCompletion();
      },
    });

    const settled = await settleRun(
      runtime,
      makeResult(),
      makeConfig(),
      'task',
      'run-1',
      controller.signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.metrics?.stopReasonCode).toBe('abort_signal');
  });

  it('fails if a mapper clears the summary on a successful result', async () => {
    const mapper: ResultMapper = {
      id: 'clear-summary',
      map: () => ({ summary: '   ' }),
    };
    const runtime = makeRuntime({
      profile: { id: 'p', mode: 'execute', resultMappers: [mapper] },
    });

    const settled = await settleRun(
      runtime,
      makeResult(),
      makeConfig(),
      'task',
      'run-1',
      new AbortController().signal,
    );

    expect(settled.success).toBe(false);
    expect(settled.error).toBe('Missing final answer.');
  });
});
