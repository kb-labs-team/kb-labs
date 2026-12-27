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
