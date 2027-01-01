import { describe, expect, it } from 'vitest';
import { runMetric, traceOutcome, traceUsage } from '../../src/tracing/run-metrics.js';
import type { AgentEvent } from '../../src/contracts/index.js';

const base = {
  timestamp: '2026-01-01T00:00:00.000Z',
  runId: 'run-1',
  sessionSeq: 1,
  agentId: 'orchestrator',
};

describe('runMetric', () => {
  it('omits sensitive payloads like task text, inputs, outputs, and arbitrary metadata', () => {
    const startMetric = runMetric({
      ...base,
      type: 'agent:start',
      data: { task: 'secret task', tier: 'medium', maxIterations: 10, toolCount: 5 },
    } as AgentEvent);
    expect(startMetric).toEqual({ ...base, type: 'agent:start', data: { tier: 'medium', toolCount: 5 } });

    const toolStart = runMetric({
      ...base,
      type: 'tool:start',
      data: { toolName: 'fs_read', input: { path: '.env' } },
    } as AgentEvent);
    expect(toolStart).toEqual({ ...base, type: 'tool:start', data: { toolName: 'fs_read' } });

    const toolEnd = runMetric({
      ...base,
      type: 'tool:end',
      data: { toolName: 'fs_read', success: true, durationMs: 12, output: 'TOP_SECRET', outputLength: 10 },
    } as AgentEvent);
    expect(toolEnd).toEqual({
      ...base,
      type: 'tool:end',
      data: { toolName: 'fs_read', success: true, durationMs: 12, outputLength: 10 },
    });
  });

  it('preserves codex vendor usage on agent:end and returns undefined for unsupported events', () => {
    const endMetric = runMetric({
      ...base,
      type: 'agent:end',
      data: {
        success: true,
        summary: 'private summary',
        iterations: 2,
        tokensUsed: 150,
        durationMs: 300,
        filesCreated: [],
        filesModified: [],
        filesRead: [],
        changeVerification: { status: 'passed' },
      },
      metadata: {
        backendId: 'codex',
        usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20, extra: 'drop' },
      },
    } as AgentEvent);
    expect(endMetric).toEqual({
      ...base,
      type: 'agent:end',
      data: { success: true, iterations: 2, tokensUsed: 150, durationMs: 300, verification: 'passed' },
      metadata: { backendId: 'codex', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20 } },
    });

    expect(runMetric({
      ...base,
      type: 'agent:error',
      data: { error: 'boom', recoverable: true },
    } as AgentEvent)).toEqual({ ...base, type: 'agent:error', data: { recoverable: true } });

    expect(runMetric({
      ...base,
      type: 'iteration:start',
      data: { iteration: 3 },
    } as AgentEvent)).toEqual({ ...base, type: 'iteration:start', iteration: 3, data: { iteration: 3 } });

    expect(runMetric({
      ...base,
      type: 'tool:confirmation',
      data: { interaction: { id: 'i-1', toolName: 'shell_exec' }, pending: true },
    } as AgentEvent)).toEqual({
      ...base,
      type: 'tool:confirmation',
      data: { id: 'i-1', toolName: 'shell_exec', pending: true },
    });

    expect(runMetric({
      ...base,
      type: 'llm:end',
      data: {
        model: 'm1', tokensUsed: 10, promptTokens: 6, completionTokens: 4,
        cachedTokens: 2, durationMs: 50, costUsd: 0.01, toolCallCount: 1,
      },
    } as AgentEvent)).toEqual({
      ...base,
      type: 'llm:end',
      data: {
        model: 'm1', tokensUsed: 10, promptTokens: 6, completionTokens: 4,
        cachedTokens: 2, durationMs: 50, costUsd: 0.01, toolCallCount: 1,
      },
    });

    expect(runMetric({
      ...base,
      type: 'thinking' as AgentEvent['type'],
      data: {},
    } as AgentEvent)).toBeUndefined();
  });
});

describe('traceOutcome', () => {
  it('resolves success, failed, stopped, recoverable error, and child-agent ignoring', () => {
    expect(traceOutcome([])).toBe('incomplete');
    expect(traceOutcome([{ type: 'agent:start' }])).toBe('incomplete');
    expect(traceOutcome([{ type: 'agent:end', data: { success: true } }])).toBe('success');
    expect(traceOutcome([{ type: 'task:end', success: false }])).toBe('failed');
    expect(traceOutcome([{ type: 'agent:end', data: { success: true, stopped: true } }])).toBe('incomplete');
    expect(traceOutcome([{ type: 'agent:error', data: { recoverable: false } }])).toBe('failed');
    expect(traceOutcome([
      { type: 'agent:end', data: { success: true } },
      { type: 'agent:error', data: { recoverable: true } },
    ])).toBe('success');
    expect(traceOutcome([
      { type: 'agent:end', data: { success: true } },
      { type: 'agent:end', parentAgentId: 'orchestrator', data: { success: false } },
    ])).toBe('success');
  });
});

describe('traceUsage', () => {
  it('aggregates modern and legacy llm usage entries', () => {
    const result = traceUsage([
      { type: 'llm:start' },
      {
        type: 'llm:end',
        data: { promptTokens: 10, completionTokens: 5, cachedTokens: 2, tokensUsed: 15, costUsd: 0.1 },
      },
      {
        type: 'llm:call',
        response: { usage: { inputTokens: 20, outputTokens: 10, cachedInputTokens: 4, totalTokens: 30 } },
        cost: { totalCost: 0.2 },
      },
    ]);
    expect(result.llm).toEqual({
      calls: 2,
      inputTokens: 30,
      outputTokens: 15,
      cachedTokens: 6,
      totalTokens: 45,
    });
    expect(result.cost.total).toBeCloseTo(0.3);
    expect(result.cost.currency).toBe('USD');
  });

  it('returns null calls and cost for codex aggregate samples and null sums when empty', () => {
    expect(traceUsage([]).llm).toEqual({
      calls: 0,
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: null,
    });
    const codex = traceUsage([
      {
        type: 'agent:end',
        metadata: { backendId: 'codex', usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 5 } },
      },
    ]);
    expect(codex.llm).toEqual({
      calls: null,
      inputTokens: 50,
      outputTokens: 10,
      cachedTokens: 5,
      totalTokens: 60,
    });
    expect(codex.cost.total).toBeNull();
  });
});
