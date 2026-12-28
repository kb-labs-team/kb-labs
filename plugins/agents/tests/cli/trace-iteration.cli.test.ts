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

import traceIterationCmd from '../../src/cli/commands/trace-iteration.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.formatTraceLoadError.mockImplementation((err: { kind: string }) => `trace error: ${err.kind}`);
});

describe('agent:trace:iteration CLI command', () => {
  it('rejects missing or non-positive --iteration flags', async () => {
    const res = await traceIterationCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', iteration: 0 } } as never,
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('summarizes all events belonging to the requested iteration', async () => {
    mocks.loadTrace.mockResolvedValue({
      ok: true,
      events: [
        { type: 'iteration:start', seq: 1, iteration: 1, timestamp: '2026-01-01T00:00:00.000Z' },
        { type: 'llm:call', seq: 2, iteration: 1, timestamp: '2026-01-01T00:00:01.000Z' },
        { type: 'tool:execution', seq: 3, iteration: 1, timestamp: '2026-01-01T00:00:02.500Z' },
        { type: 'iteration:start', seq: 4, iteration: 2, timestamp: '2026-01-01T00:00:03.000Z' },
      ],
    });

    const res = await traceIterationCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', iteration: 1, json: true } } as never,
    );
    expect(res).toMatchObject({
      success: true,
      command: 'trace:iteration',
      data: {
        iteration: 1,
        summary: { eventCount: 3, llmCalls: 1, toolCalls: 1, errors: 0, durationMs: 2500 },
      },
    });
  });
});
