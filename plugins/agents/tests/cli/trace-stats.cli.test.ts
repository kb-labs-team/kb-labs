import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  loadTrace: vi.fn(),
  formatTraceLoadError: vi.fn((err: { kind: string }) => `trace error: ${err.kind}`),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('../../src/tracing/index.js', () => ({
  loadTrace: mocks.loadTrace,
  formatTraceLoadError: mocks.formatTraceLoadError,
}));

import traceStatsCmd from '../../src/cli/commands/trace-stats.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.formatTraceLoadError.mockImplementation((err: { kind: string }) => `trace error: ${err.kind}`);
});

describe('agent:trace:stats CLI command', () => {
  it('returns KB_RUNTIME_INPUT_INVALID when trace is missing', async () => {
    mocks.loadTrace.mockResolvedValue({ ok: false, error: { kind: 'not_found' } });
    const res = await traceStatsCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 'missing', json: true } } as never,
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'trace error: not_found' },
    });
  });

  it('aggregates iterations, token usage, cost, and tool counts', async () => {
    mocks.loadTrace.mockResolvedValue({
      ok: true,
      events: [
        { type: 'iteration:start', seq: 1, iteration: 1, timestamp: '2026-01-01T00:00:00.000Z' },
        {
          type: 'llm:call',
          seq: 2,
          iteration: 1,
          timestamp: '2026-01-01T00:00:01.000Z',
          response: { usage: { inputTokens: 100, outputTokens: 25 } },
          cost: { totalCost: 0.005 },
        },
        {
          type: 'tool:execution',
          seq: 3,
          iteration: 1,
          timestamp: '2026-01-01T00:00:02.000Z',
          tool: { name: 'fs_read' },
          output: { success: true },
        },
        { type: 'iteration:end', seq: 4, iteration: 1, timestamp: '2026-01-01T00:00:02.500Z' },
        { type: 'task:end', seq: 5, iteration: 1, success: true, timestamp: '2026-01-01T00:00:03.000Z' },
      ],
    });

    const res = await traceStatsCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', json: true } } as never,
    );
    expect(res).toMatchObject({
      success: true,
      command: 'trace:stats',
      data: {
        status: 'success',
        iterations: { total: 1, completed: 1 },
        llm: { calls: 1, inputTokens: 100, outputTokens: 25, totalTokens: 125 },
        tools: { totalCalls: 1, successful: 1, failed: 0, byTool: { fs_read: 1 } },
        cost: { total: 0.005, currency: 'USD' },
        errors: 0,
      },
    });
  });
});

// case: S-372.13
it.each([
  { status: 'incomplete', end: { type: 'agent:end', parentAgentId: 'a', data: { success: true } } },
  { status: 'incomplete', end: { type: 'tool:end', data: { success: true, toolName: 'report' } } },
  { status: 'failed', end: { type: 'agent:end', data: { success: false } } },
  { status: 'success', end: { type: 'agent:end', data: { success: true } } },
])('requires explicit root completion and counts native usage ($status)', async ({ status, end }) => {
  mocks.loadTrace.mockResolvedValue({ ok: true, events: [
    { type: 'agent:start' }, { type: 'llm:start' },
    { type: 'llm:end', data: { promptTokens: 110, completionTokens: 7, cachedTokens: 90 } }, end,
  ] });
  const result = await traceStatsCmd.execute(createMockContext({ ui: createCapturedUI().ui }),
    { flags: { 'task-id': 'run-1', json: true } } as never);
  expect(result).toMatchObject({ data: { status, cost: { total: null },
    llm: { calls: 1, inputTokens: 110, outputTokens: 7, cachedTokens: 90, totalTokens: 117 } } });
});

// case: S-372.13
it('does not turn a vendor aggregate into an invented request', async () => {
  mocks.loadTrace.mockResolvedValue({ ok: true, events: [
    { type: 'agent:start' },
    { type: 'agent:end', data: { success: true }, metadata: { backendId: 'codex', usage: { inputTokens: 30, outputTokens: 6 } } },
  ] });
  const result = await traceStatsCmd.execute(createMockContext({ ui: createCapturedUI().ui }),
    { flags: { 'task-id': 'run-2', json: true } } as never);
  expect(result).toMatchObject({ data: { status: 'success',
    llm: { calls: null, inputTokens: 30, outputTokens: 6, cachedTokens: null, totalTokens: 36 } } });
});
