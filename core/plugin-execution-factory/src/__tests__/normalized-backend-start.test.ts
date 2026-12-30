import { describe, expect, it, vi } from 'vitest';
import { createNormalizedExecutionBackend } from '../factory.js';
import type { ExecutionStartOutcome, NormalizedHealthStatus } from '../types.js';
import { NoOpLogger } from '@kb-labs/core-platform/noop';

describe('NormalizingExecutionBackend.start()', () => {
  // case: S-242.5
  it('forwards start() to the underlying worker-pool backend and defaults to ready when omitted', async () => {
    const outcome: ExecutionStartOutcome = { status: 'ready' };
    const start = vi.fn(async () => outcome);
    const base = {
      execute: vi.fn(async () => ({ ok: true as const, executionTimeMs: 0 })),
      health: vi.fn(async (): Promise<NormalizedHealthStatus> => ({
        healthy: true,
        backend: 'worker-pool',
        executionMode: 'worker-pool',
      })),
      stats: vi.fn(async () => ({
        totalExecutions: 0,
        successCount: 0,
        errorCount: 0,
        avgExecutionTimeMs: 0,
      })),
      shutdown: vi.fn(async () => {}),
    };

    const normalizedWithStart = createNormalizedExecutionBackend(
      { ...base, start },
      new NoOpLogger(),
      'worker-pool',
    );
    expect(typeof normalizedWithStart.start).toBe('function');
    await expect(normalizedWithStart.start?.()).resolves.toEqual({ status: 'ready' });
    expect(start).toHaveBeenCalledTimes(1);

    const recoveringStart = vi.fn(async (): Promise<ExecutionStartOutcome> => ({
      status: 'recovering',
      failure: {
        code: 'WORKER_START_FAILED',
        message: 'starting',
        at: new Date().toISOString(),
        attempt: 1,
        retryInMs: 500,
      },
    }));
    const normalizedRecovering = createNormalizedExecutionBackend(
      { ...base, start: recoveringStart },
      new NoOpLogger(),
      'worker-pool',
    );
    await expect(normalizedRecovering.start?.()).resolves.toMatchObject({ status: 'recovering' });
    expect(recoveringStart).toHaveBeenCalledTimes(1);

    const normalizedWithoutStart = createNormalizedExecutionBackend(
      base,
      new NoOpLogger(),
      'in-process',
    );
    await expect(normalizedWithoutStart.start?.()).resolves.toEqual({ status: 'ready' });
  });
});
