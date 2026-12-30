/**
 * Zero-mock integration tests for worker-pool passive inspection and atomic
 * manual recycle (S-468.2, S-468.4).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { WorkerPoolBackend } from '../backends/worker-pool/backend.js';
import { createIsolatedExecutionBackend } from '../isolated-backend.js';
import { createNormalizedExecutionBackend } from '../factory.js';
import type { ExecutionRequest } from '../types.js';
import type { PlatformServices } from '@kb-labs/plugin-contracts';

const SLOW_WORKER_SCRIPT = `
let currentTimer = null;
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'health') {
    process.send({ type: 'healthOk' });
    return;
  }
  if (msg.type === 'shutdown') {
    if (currentTimer) clearTimeout(currentTimer);
    process.exit(0);
    return;
  }
  if (msg.type === 'execute') {
    const delayMs = Number((msg.request && msg.request.input && msg.request.input.delayMs) || 0);
    currentTimer = setTimeout(() => {
      currentTimer = null;
      process.send({
        type: 'result',
        requestId: msg.requestId,
        result: { ok: true, data: { workerId: process.env.KB_WORKER_ID || null }, executionTimeMs: delayMs },
      });
    }, delayMs);
  }
});
process.send({ type: 'ready' });
`;

function makeRequest(delayMs: number, id: string): ExecutionRequest {
  return {
    executionId: id,
    pluginRoot: '/tmp/fake-plugin',
    handlerRef: './handler.js',
    input: { delayMs },
    timeoutMs: 5_000,
    descriptor: {
      pluginId: '@kb-labs/test-plugin',
      pluginVersion: '1.0.0',
      hostType: 'rest',
      requestId: id,
      permissions: {},
      hostContext: { host: 'rest' },
      config: {},
    },
  } as unknown as ExecutionRequest;
}

describe('worker-pool inspection & atomic recycle (S-468)', () => {
  const dirs: string[] = [];
  const backends: Array<{ shutdown(): Promise<void> }> = [];

  afterEach(async () => {
    for (const backend of backends.splice(0)) {
      await backend.shutdown().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createWorkerPool(min: number, max: number) {
    const dir = await mkdtemp(join(tmpdir(), 'kb-wp-inspect-'));
    dirs.push(dir);
    const workerScript = join(dir, 'worker.mjs');
    await writeFile(workerScript, SLOW_WORKER_SCRIPT, 'utf8');
    const logger = new NoOpLogger();
    const raw = new WorkerPoolBackend({
      platform: { logger, getAdapter: () => undefined } as unknown as PlatformServices,
      workerScript,
      min,
      max,
      maxRequestsPerWorker: 100,
      maxUptimeMsPerWorker: 60_000,
      maxQueueSize: 10,
      acquireTimeoutMs: 2_000,
      healthCheckIntervalMs: 60_000,
    });
    const normalized = createNormalizedExecutionBackend(raw, logger, 'worker-pool');
    backends.push(normalized);
    return normalized;
  }

  // case: S-468.2
  it('passively reports limits and empty workers before start() without spawning processes', async () => {
    const backend = await createWorkerPool(1, 3);
    const before = backend.inspectWorkers!();
    expect(before.workers).toEqual([]);
    expect(before.limits).toMatchObject({
      min: 1,
      max: 3,
      maxRequestsPerWorker: 100,
      maxUptimeMsPerWorker: 60_000,
      maxQueueSize: 10,
      acquireTimeoutMs: 2_000,
      healthCheckIntervalMs: 60_000,
    });

    const outcome = await backend.start!();
    expect(outcome).toEqual({ status: 'ready' });

    const after = backend.inspectWorkers!();
    expect(after.workers).toHaveLength(1);
    expect(after.workers[0]).toMatchObject({
      state: 'idle',
      healthy: true,
      requestCount: 0,
    });
    expect(typeof after.workers[0]!.pid).toBe('number');
    expect(after.workers[0]!.uptimeMs).toBeGreaterThanOrEqual(0);
  });

  // case: S-468.4
  it('atomically recycles an idle worker, rejects duplicate recycle, and replaces capacity', async () => {
    const backend = await createWorkerPool(1, 2);
    await backend.start!();

    const initialWorker = backend.inspectWorkers!().workers[0]!;
    expect(initialWorker.state).toBe('idle');

    // First recycle reserves the worker synchronously as draining.
    const first = backend.recycleWorker!(initialWorker.id);
    expect(first).toEqual({ ok: true, workerId: initialWorker.id, state: 'draining' });
    // Verify the actual tracked worker state flipped to draining immediately (not just the return literal).
    expect(backend.inspectWorkers!().workers.find((w) => w.id === initialWorker.id)?.state).toBe('draining');

    // Immediate second call sees draining/busy and refuses.
    const second = backend.recycleWorker!(initialWorker.id);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe('busy');
    }

    // Missing worker returns not_found.
    expect(backend.recycleWorker!('worker_does_not_exist')).toEqual({
      ok: false,
      reason: 'not_found',
    });

    // Pool automatically replaces the recycled worker with a fresh idle worker.
    const deadline = Date.now() + 5_000;
    let replacementId: string | undefined;
    while (Date.now() < deadline) {
      const current = backend.inspectWorkers!().workers;
      const idleFresh = current.find((w) => w.id !== initialWorker.id && w.state === 'idle' && w.healthy);
      if (idleFresh) {
        replacementId = idleFresh.id;
        break;
      }
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    expect(replacementId).toBeDefined();
    expect(replacementId).not.toBe(initialWorker.id);
  });

  // case: S-468.4
  it('preserves scaled-out capacity above min when manually recycling an idle worker while another is busy', async () => {
    const backend = await createWorkerPool(1, 2);
    await backend.start!();

    // Occupy worker 1 and send a second concurrent call so the pool scales to 2 workers.
    const p1 = backend.execute(makeRequest(600, 'scale-1'));
    const busyDeadline = Date.now() + 2_000;
    while (Date.now() < busyDeadline) {
      if (backend.inspectWorkers!().workers.some((w) => w.state === 'busy')) { break; }
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    const p2 = backend.execute(makeRequest(50, 'scale-2'));
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    expect(backend.inspectWorkers!().workers).toHaveLength(2);

    const beforeRecycle = backend.inspectWorkers!().workers;
    const originalIds = new Set(beforeRecycle.map((w) => w.id));
    const idleWorker = beforeRecycle.find((w) => w.state === 'idle');
    expect(idleWorker).toBeDefined();
    expect(backend.recycleWorker!(idleWorker!.id)).toEqual({
      ok: true,
      workerId: idleWorker!.id,
      state: 'draining',
    });

    // Even though min=1 and the busy worker is still alive, a brand-new replacement must spawn.
    const replaceDeadline = Date.now() + 5_000;
    let replaced = false;
    while (Date.now() < replaceDeadline) {
      const workers = backend.inspectWorkers!().workers;
      if (workers.length >= 2 && workers.some((w) => !originalIds.has(w.id) && w.state === 'idle' && w.healthy)) {
        replaced = true;
        break;
      }
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    expect(replaced).toBe(true);
    expect((await p1).ok).toBe(true);
  }, 15_000);

  // case: S-468.2
  it('forwards start/inspectWorkers/recycleWorker through createIsolatedExecutionBackend (workspace-agent routing)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-wp-iso-'));
    dirs.push(dir);
    const workerScript = join(dir, 'worker.mjs');
    await writeFile(workerScript, SLOW_WORKER_SCRIPT, 'utf8');
    const logger = new NoOpLogger();

    const isolated = createIsolatedExecutionBackend({
      localBackend: {
        platform: { logger, getAdapter: () => undefined } as unknown as PlatformServices,
        mode: 'worker-pool',
        workerPool: { min: 1, max: 2 },
      },
      strictIsolation: {
        buildTransport: () => ({ execute: async () => { throw new Error('unused'); } }),
        fallbackPolicy: 'local',
      },
    });
    backends.push(isolated);
    expect(typeof isolated.start).toBe('function');
    expect(typeof isolated.inspectWorkers).toBe('function');
    expect(typeof isolated.recycleWorker).toBe('function');
    expect(isolated.inspectWorkers!().limits.min).toBe(1);
    expect(isolated.inspectWorkers!().limits.max).toBe(2);
    expect(isolated.recycleWorker!('missing')).toEqual({ ok: false, reason: 'not_found' });
  });

  // case: S-468.4
  it('refuses to recycle a busy worker while execution is in flight', async () => {
    const backend = await createWorkerPool(1, 1);
    await backend.start!();

    const workerId = backend.inspectWorkers!().workers[0]!.id;
    const inflight = backend.execute(makeRequest(350, 'exec-busy-1'));

    // Wait until worker is busy.
    const busyDeadline = Date.now() + 2_000;
    while (Date.now() < busyDeadline) {
      const w = backend.inspectWorkers!().workers.find((entry) => entry.id === workerId);
      if (w?.state === 'busy') { break; }
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }

    const recycleBusy = backend.recycleWorker!(workerId);
    expect(recycleBusy).toEqual({ ok: false, reason: 'busy', state: 'busy' });

    const execResult = await inflight;
    expect(execResult.ok).toBe(true);
    expect(execResult.metadata?.workerId).toBe(workerId);
  });
});
