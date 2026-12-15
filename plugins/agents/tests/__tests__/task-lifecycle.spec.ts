import { describe, expect, it, vi } from 'vitest';
import { TaskMiddleware } from '../../src/core/middleware/builtin/task-middleware.js';
import type { SpawnAgentResult } from '../../src/contracts/spawn.js';

const outcome = (success: boolean): SpawnAgentResult => ({
  success, summary: success ? 'done' : '', error: success ? undefined : 'failed',
  filesRead: [], filesModified: [], filesCreated: [], iterations: 1, tokensUsed: 1,
  durationMs: 1, preset: 'research',
});

describe('delegated task lifecycle', () => {
  // case: S-366.2
  it('keeps failed results and successful siblings distinct', async () => {
    const tasks = new TaskMiddleware({ maxConcurrent: 2 });
    tasks.setSpawnFn(async req => outcome(req.task !== 'fail'));
    const a = await tasks.submit('a', { task: 'fail' });
    const b = await tasks.submit('b', { task: 'ok' });
    await Promise.all([tasks.collect(a.id), tasks.collect(b.id)]);
    expect(tasks.getStatus(a.id)).toMatchObject({ status: 'failed', error: 'failed' });
    expect(tasks.getStatus(b.id)).toMatchObject({ status: 'completed', result: 'done' });
  });

  // case: S-366.3
  // case: S-366.4
  it('bounds the queue and cancels running and pending work on stop', async () => {
    const tasks = new TaskMiddleware({ maxConcurrent: 1, maxQueueSize: 1 });
    const spawn = vi.fn(async (_req, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return outcome(false);
    });
    tasks.setSpawnFn(spawn);
    const a = await tasks.submit('a', { task: 'a' });
    const b = await tasks.submit('b', { task: 'b' });
    expect(b.status).toBe('pending');
    await expect(tasks.submit('c', { task: 'c' })).rejects.toThrow(/queue/i);
    await tasks.onStop();
    await Promise.allSettled([tasks.collect(a.id), tasks.collect(b.id)]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(tasks.getStatus(b.id)).toMatchObject({ status: 'failed' });
  });
});

describe('delegation depth', () => {
  // case: S-366.3
  it('rejects before starting a child at the depth limit', async () => {
    const tasks = new TaskMiddleware({ depth: 3, maxDepth: 3 });
    const spawn = vi.fn(async () => outcome(true));
    tasks.setSpawnFn(spawn);
    await expect(tasks.submit('deep', { task: 'deep' })).rejects.toThrow(/depth/i);
    expect(spawn).not.toHaveBeenCalled();
    expect(tasks.getStatus()).toEqual([]);
  });
});
