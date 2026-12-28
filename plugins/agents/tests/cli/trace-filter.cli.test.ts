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

import traceFilterCmd from '../../src/cli/commands/trace-filter.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.formatTraceLoadError.mockImplementation((err: { kind: string }) => `trace error: ${err.kind}`);
});

describe('agent:trace:filter CLI command', () => {
  it('rejects missing or unknown --type values', async () => {
    const missing = await traceFilterCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1' } } as never,
    );
    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'Missing required --type flag' },
    });

    const invalid = await traceFilterCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', type: 'not:real' } } as never,
    );
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('filters loaded events by type and returns matching count', async () => {
    mocks.loadTrace.mockResolvedValue({
      ok: true,
      events: [
        { type: 'llm:call', seq: 1, timestamp: '2026-01-01T00:00:00.000Z' },
        { type: 'tool:execution', seq: 2, timestamp: '2026-01-01T00:00:01.000Z' },
        { type: 'llm:call', seq: 3, timestamp: '2026-01-01T00:00:02.000Z' },
      ],
    });

    const res = await traceFilterCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', type: 'llm:call', json: true } } as never,
    );
    expect(res).toMatchObject({
      success: true,
      command: 'trace:filter',
      data: { eventType: 'llm:call', count: 2 },
    });
  });
});
