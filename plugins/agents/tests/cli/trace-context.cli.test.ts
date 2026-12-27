import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  loadTrace: vi.fn(),
  formatTraceLoadError: vi.fn((err: { kind: string }) => `trace error: ${err.kind}`),
}));

vi.mock('../../src/tracing/index.js', () => ({
  loadTrace: mocks.loadTrace,
  formatTraceLoadError: mocks.formatTraceLoadError,
}));

import traceContextCmd from '../../src/cli/commands/trace-context.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.formatTraceLoadError.mockImplementation((err: { kind: string }) => `trace error: ${err.kind}`);
});

describe('agent:trace:context CLI command', () => {
  it('returns KB_RUNTIME_INPUT_INVALID when trace cannot be loaded', async () => {
    mocks.loadTrace.mockResolvedValue({ ok: false, error: { kind: 'not_found' } });
    const res = await traceContextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 'missing', json: true } } as never,
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID', message: 'trace error: not_found' },
    });
  });

  it('pairs context:snapshot with llm_response and filters by iteration', async () => {
    const ts = '2026-01-01T00:00:00.000Z';
    mocks.loadTrace.mockResolvedValue({
      ok: true,
      events: [
        {
          type: 'context:snapshot',
          timestamp: ts,
          iteration: 1,
          tier: 'medium',
          messageCount: 2,
          totalChars: 100,
          estimatedTokens: 25,
          toolCount: 4,
          messages: [{ index: 0, role: 'user', chars: 100 }],
        },
        {
          type: 'llm_response',
          timestamp: ts,
          content: 'done',
          hasToolCalls: false,
          toolCallsCount: 0,
        },
        {
          type: 'llm:end',
          timestamp: ts,
          tokensUsed: 42,
          durationMs: 150,
        },
      ],
    });

    const res = await traceContextCmd.execute(
      createMockContext({ ui: createCapturedUI().ui }),
      { flags: { 'task-id': 't1', iteration: 1, json: true } } as never,
    );
    expect(res).toMatchObject({
      success: true,
      iterations: [{ iteration: 1, tokensUsed: 42, durationMs: 150 }],
    });
  });
});
