import { describe, expect, it, vi } from 'vitest';
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { FaultInjectingStorage, mockLogger } from '@kb-labs/shared-testing';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { RunSnapshotStorage, WORKFLOW_SNAPSHOT_TTL_MS } from '../run-snapshot.js';
import { workflowDeadLetterIdentity } from '../dead-letter-key.js';
import { workflowDeadLetterPath, workflowSnapshotPath } from '../project-run-storage.js';
import { WorkflowEngine } from '../engine.js';
import { EnvSecretProvider } from '../secrets.js';

function makeRun(id: string): WorkflowRun {
  return {
    id,
    name: 'snap-test',
    version: '1.0.0',
    status: 'success',
    trigger: { type: 'manual' },
    queuedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    jobs: [],
  } as unknown as WorkflowRun;
}

describe('RunSnapshotStorage & workflow DLQ storage migration (S-481.2)', () => {
  // case: S-481.2
  it('writes snapshots exclusively to IStorage, falls back to legacy ICache only on absence, and deletes both', async () => {
    const projectId = 'prj_snap_001';
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const cacheSetSpy = vi.spyOn(cache, 'set');
    const logger = mockLogger();
    let nowMs = 1_000_000;
    const store = new RunSnapshotStorage(storage, projectId, logger, cache, () => nowMs);

    const run = makeRun('run-1');
    await store.createSnapshot(run, { s1: { ok: true } }, { FOO: 'bar' });

    expect(cacheSetSpy).not.toHaveBeenCalled();
    const raw = await storage.read(workflowSnapshotPath(projectId, run.id));
    expect(raw).not.toBeNull();
    const envelope = JSON.parse(raw!.toString('utf8')) as { expiresAt: number };
    expect(envelope.expiresAt).toBe(nowMs + WORKFLOW_SNAPSHOT_TTL_MS);

    const loaded = await store.getSnapshot(run.id);
    expect(loaded).toMatchObject({ runId: run.id, stepOutputs: { s1: { ok: true } }, env: { FOO: 'bar' } });
    expect((loaded as unknown as Record<string, unknown>).expiresAt).toBeUndefined();

    // Legacy fallback only when storage entry is genuinely absent.
    const legacyRun = makeRun('run-legacy');
    await cache.set(`workflow:snapshot:${legacyRun.id}`, JSON.stringify({
      runId: legacyRun.id,
      run: legacyRun,
      stepOutputs: {},
      env: {},
      createdAt: new Date(nowMs).toISOString(),
      version: '1.0.0',
    }));
    expect((await store.getSnapshot(legacyRun.id))?.runId).toBe(legacyRun.id);

    // Corrupted storage entry must NOT fall back to legacy cache.
    const corruptRun = makeRun('run-corrupt');
    await cache.set(`workflow:snapshot:${corruptRun.id}`, JSON.stringify({
      runId: corruptRun.id,
      run: corruptRun,
      stepOutputs: {},
      env: {},
      createdAt: new Date(nowMs).toISOString(),
      version: '1.0.0',
    }));
    await storage.write(workflowSnapshotPath(projectId, corruptRun.id), Buffer.from('{bad-json', 'utf8'));
    expect(await store.getSnapshot(corruptRun.id)).toBeNull();

    // Expired storage entry must NOT fall back to legacy cache and is removed by sweepExpired.
    nowMs += WORKFLOW_SNAPSHOT_TTL_MS + 1;
    await cache.set(`workflow:snapshot:${run.id}`, JSON.stringify({
      runId: run.id,
      run,
      stepOutputs: {},
      env: {},
      createdAt: new Date(1_000_000).toISOString(),
      version: '1.0.0',
    }));
    expect(await store.getSnapshot(run.id)).toBeNull();
    expect(await store.sweepExpired(nowMs)).toBe(1);
    expect(await storage.read(workflowSnapshotPath(projectId, run.id))).toBeNull();

    // Storage read error must NOT fall back to legacy cache.
    const faulty = new FaultInjectingStorage(storage, async (op) =>
      op.name === 'read' ? new Error('disk offline') : undefined,
    );
    const faultyStore = new RunSnapshotStorage(faulty, projectId, logger, cache, () => nowMs);
    expect(await faultyStore.getSnapshot(legacyRun.id)).toBeNull();

    // deleteSnapshot removes both storage and legacy cache copies.
    await store.createSnapshot(legacyRun, {}, {});
    await store.deleteSnapshot(legacyRun.id);
    expect(await storage.read(workflowSnapshotPath(projectId, legacyRun.id))).toBeNull();
    expect(await cache.get(`workflow:snapshot:${legacyRun.id}`)).toBeNull();
  });

  // case: S-481.2
  it('writes dead-letter entries to IStorage instead of ICache and sweeps expired DLQ files', async () => {
    const projectId = 'prj_dlq_001';
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const cacheSetSpy = vi.spyOn(cache, 'set');
    const engine = new WorkflowEngine({
      projectId,
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger: mockLogger(),
      secretProvider: new EnvSecretProvider(),
    });
    try {
      const run = await engine.createRun({
        spec: {
          name: 'dlq-storage',
          version: '1.0.0',
          on: { manual: true },
          jobs: {
            main: { runsOn: 'local', steps: [{ name: 'Fail', uses: 'builtin:shell', with: { run: 'false' } }] },
          },
        },
        trigger: { type: 'manual' },
      });
      const job = run.jobs[0]!;
      await engine.markJobStarted(run.id, job.id);
      await engine.markJobFailed(run.id, job.id, new Error('boom'), undefined, false);

      const dlqPath = workflowDeadLetterPath(projectId, workflowDeadLetterIdentity(run.id, job.id));
      const dlqRaw = await storage.read(dlqPath);
      expect(dlqRaw).not.toBeNull();
      const parsed = JSON.parse(dlqRaw!.toString('utf8')) as { runId: string; jobId: string; expiresAt: number };
      expect(parsed.runId).toBe(run.id);
      expect(parsed.jobId).toBe(job.id);
      expect(parsed.expiresAt).toBeGreaterThan(Date.now());

      // No DLQ key written to ICache.
      const dlqCacheCalls = cacheSetSpy.mock.calls.filter(([key]) => String(key).includes('dlq'));
      expect(dlqCacheCalls).toHaveLength(0);

      // Sweeping past expiry deletes both snapshot and DLQ files.
      const swept = await engine.sweepExpiredArtifacts(parsed.expiresAt + 1);
      expect(swept.dlq).toBeGreaterThanOrEqual(1);
      expect(await storage.read(dlqPath)).toBeNull();
    } finally {
      await engine.dispose();
    }
  });

  // case: S-481.2
  it('deletes legacy cache before storage on deleteSnapshot and sweepExpired so failures never resurrect snapshots', async () => {
    const projectId = 'prj_snap_order';
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const logger = mockLogger();
    let nowMs = 1_000_000;
    const store = new RunSnapshotStorage(storage, projectId, logger, cache, () => nowMs);
    const run = makeRun('run-order');

    await store.createSnapshot(run, {}, {});
    await cache.set(`workflow:snapshot:${run.id}`, JSON.stringify({
      runId: run.id,
      run,
      stepOutputs: {},
      env: {},
      createdAt: new Date(nowMs).toISOString(),
      version: '1.0.0',
    }));

    const callOrder: string[] = [];
    const origCacheDelete = cache.delete.bind(cache);
    const origStorageDelete = storage.delete.bind(storage);
    const cacheDeleteSpy = vi.spyOn(cache, 'delete').mockImplementation(async (key) => {
      callOrder.push(`cache:${key}`);
      return origCacheDelete(key);
    });
    const storageDeleteSpy = vi.spyOn(storage, 'delete').mockImplementation(async (path) => {
      callOrder.push(`storage:${path}`);
      return origStorageDelete(path);
    });

    // If legacyCache.delete fails, storage entry must remain intact (no resurrection).
    cacheDeleteSpy.mockRejectedValueOnce(new Error('cache down'));
    await expect(store.deleteSnapshot(run.id)).rejects.toThrow('cache down');
    expect(await storage.read(workflowSnapshotPath(projectId, run.id))).not.toBeNull();

    callOrder.length = 0;
    await store.deleteSnapshot(run.id);
    expect(callOrder).toEqual([
      `cache:workflow:snapshot:${run.id}`,
      `storage:${workflowSnapshotPath(projectId, run.id)}`,
    ]);

    // sweepExpired deletes legacy cache BEFORE storage and logs failures without deleting storage.
    await store.createSnapshot(run, {}, {});
    await cache.set(`workflow:snapshot:${run.id}`, JSON.stringify({
      runId: run.id,
      run,
      stepOutputs: {},
      env: {},
      createdAt: new Date(nowMs).toISOString(),
      version: '1.0.0',
    }));
    nowMs += WORKFLOW_SNAPSHOT_TTL_MS + 1;

    cacheDeleteSpy.mockRejectedValueOnce(new Error('cache sweep down'));
    expect(await store.sweepExpired(nowMs)).toBe(0);
    expect(await storage.read(workflowSnapshotPath(projectId, run.id))).not.toBeNull();

    callOrder.length = 0;
    expect(await store.sweepExpired(nowMs)).toBe(1);
    expect(callOrder).toEqual([
      `cache:workflow:snapshot:${run.id}`,
      `storage:${workflowSnapshotPath(projectId, run.id)}`,
    ]);
    expect(await cache.get(`workflow:snapshot:${run.id}`)).toBeNull();

    storageDeleteSpy.mockRestore();
    cacheDeleteSpy.mockRestore();
  });

  // case: S-481.2
  it('isolates per-file failures during sweepExpired using Promise.allSettled', async () => {
    const projectId = 'prj_snap_settled';
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const logger = mockLogger();
    const warnSpy = vi.spyOn(logger, 'warn');
    const nowMs = 2_000_000;
    const store = new RunSnapshotStorage(storage, projectId, logger, cache, () => nowMs);

    const runOk = makeRun('run-ok');
    const runFail = makeRun('run-fail');
    await store.createSnapshot(runOk, {}, {});
    await store.createSnapshot(runFail, {}, {});

    const faulty = new FaultInjectingStorage(storage, async (op) =>
      op.name === 'delete' && op.path.includes('run-fail') ? new Error('eperm') : undefined,
    );
    const faultyStore = new RunSnapshotStorage(faulty, projectId, logger, cache, () => nowMs);

    expect(await faultyStore.sweepExpired(nowMs + WORKFLOW_SNAPSHOT_TTL_MS + 1)).toBe(1);
    expect(await storage.read(workflowSnapshotPath(projectId, runOk.id))).toBeNull();
    expect(await storage.read(workflowSnapshotPath(projectId, runFail.id))).not.toBeNull();
    expect(warnSpy).toHaveBeenCalled();
  });

  // case: S-481.2
  it('rejects malformed snapshot payloads and missing expiresAt in storage', async () => {
    const projectId = 'prj_snap_validate';
    const storage = new InMemoryStorage();
    const logger = mockLogger();
    const nowMs = 3_000_000;
    const store = new RunSnapshotStorage(storage, projectId, logger, undefined, () => nowMs);
    const run = makeRun('run-valid');

    const badPayloads = [
      'null',
      '[]',
      JSON.stringify({ runId: 'wrong-id', run, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run: null, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run: { ...run, id: 'other' }, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run: { ...run, jobs: 'nope' }, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run: { ...run, status: 123 }, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run, stepOutputs: { s1: 'not-an-object' }, env: {}, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run, stepOutputs: {}, env: { A: 42 }, createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run, stepOutputs: {}, env: {}, refs: 'bad', createdAt: new Date(nowMs).toISOString(), expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run, stepOutputs: {}, env: {}, createdAt: 12345, expiresAt: nowMs + 10_000 }),
      JSON.stringify({ runId: run.id, run, stepOutputs: {}, env: {}, createdAt: new Date(nowMs).toISOString() }),
    ];

    for (const payload of badPayloads) {
      await storage.write(workflowSnapshotPath(projectId, run.id), Buffer.from(payload, 'utf8'));
      expect(await store.getSnapshot(run.id)).toBeNull();
    }
  });

  // case: S-481.2
  it('serializes deleteSnapshot legacy-cache deletion with concurrent createSnapshot under the path lock', async () => {
    const projectId = 'prj_snap_lock';
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const logger = mockLogger();
    const nowMs = 4_000_000;
    const store = new RunSnapshotStorage(storage, projectId, logger, cache, () => nowMs);
    const run = makeRun('run-race');

    await store.createSnapshot(run, { old: { v: 1 } }, {});
    let releaseCacheDelete!: () => void;
    const cacheGate = new Promise<void>((resolve) => { releaseCacheDelete = resolve; });
    const origCacheDelete = cache.delete.bind(cache);
    let cacheDeleteStarted!: () => void;
    const started = new Promise<void>((resolve) => { cacheDeleteStarted = resolve; });
    vi.spyOn(cache, 'delete').mockImplementationOnce(async (key) => {
      cacheDeleteStarted();
      await cacheGate;
      return origCacheDelete(key);
    });

    const delPromise = store.deleteSnapshot(run.id);
    await started;
    const createPromise = store.createSnapshot(run, { fresh: { v: 2 } }, {});
    releaseCacheDelete();
    await Promise.all([delPromise, createPromise]);

    const loaded = await store.getSnapshot(run.id);
    expect(loaded?.stepOutputs).toEqual({ fresh: { v: 2 } });
  });
});
