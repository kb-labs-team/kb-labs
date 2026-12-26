import { describe, it, expect, beforeEach } from 'vitest';
import { ConcurrencyManager } from '../concurrency-manager.js';
import { ProjectScopedCache } from '../project-scoped-cache.js';
import type { BaseDocument, ICache } from '@kb-labs/core-platform';
import { InMemoryCache, createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockLogger } from '@kb-labs/shared-testing';

class MockCache implements ICache {
  private store = new Map<string, any>();
  async get<T>(key: string): Promise<T | null> { return this.store.get(key) ?? null; }
  async set<T>(key: string, value: T): Promise<void> { this.store.set(key, value); }
  async delete(key: string): Promise<void> { this.store.delete(key); }
  async clear(): Promise<void> { this.store.clear(); }
  async has(key: string): Promise<boolean> { return this.store.has(key); }
  async zadd(): Promise<void> {}
  async zrangebyscore(): Promise<string[]> { return []; }
  async zrem(): Promise<void> {}
  async setIfNotExists<T>(key: string, value: T): Promise<boolean> {
    if (this.store.has(key)) { return false; }
    this.store.set(key, value);
    return true;
  }
  async getStats() { return { totalEntries: 0, totalSize: 0, hitRate: 0, missRate: 0, evictions: 0, status: 'ok' as const }; }
  async getHealth() { return { status: 'ok' as const }; }
  async stop() {}
}


interface ConcurrencyLeaseDoc extends BaseDocument {
  group: string;
  owner?: string;
  expiresAtMs?: number;
}

describe('ConcurrencyManager', () => {
  let cache: MockCache;
  let mgr: ConcurrencyManager;

  beforeEach(() => {
    cache = new MockCache();
    mgr = new ConcurrencyManager(cache, mockLogger());
  });

  it('acquires lock for empty group', async () => {
    const acquired = await mgr.acquire('deploy', 'run-1');
    expect(acquired).toBe(true);
  });

  it('blocks second acquire on same group', async () => {
    await mgr.acquire('deploy', 'run-1');
    const second = await mgr.acquire('deploy', 'run-2');
    expect(second).toBe(false);
  });

  it('allows acquire after release', async () => {
    await mgr.acquire('deploy', 'run-1');
    await mgr.release('deploy', 'run-1');

    const acquired = await mgr.acquire('deploy', 'run-2');
    expect(acquired).toBe(true);
  });

  it('release only works for the holding runId', async () => {
    await mgr.acquire('deploy', 'run-1');

    // Wrong runId — should NOT release
    await mgr.release('deploy', 'run-wrong');

    const acquired = await mgr.acquire('deploy', 'run-2');
    expect(acquired).toBe(false); // still locked by run-1
  });

  it('getActiveRun returns the holding runId', async () => {
    await mgr.acquire('deploy', 'run-42');
    const active = await mgr.getActiveRun('deploy');
    expect(active).toBe('run-42');
  });

  it('getActiveRun returns null when no lock', async () => {
    const active = await mgr.getActiveRun('deploy');
    expect(active).toBeNull();
  });

  it('different groups are independent', async () => {
    const a = await mgr.acquire('group-a', 'run-1');
    const b = await mgr.acquire('group-b', 'run-2');

    expect(a).toBe(true);
    expect(b).toBe(true);
  });

  it('release + re-acquire cycle works', async () => {
    await mgr.acquire('release-test', 'run-1');
    await mgr.release('release-test', 'run-1');
    await mgr.acquire('release-test', 'run-2');
    await mgr.release('release-test', 'run-2');
    const final = await mgr.acquire('release-test', 'run-3');
    expect(final).toBe(true);
  });
});

describe('ConcurrencyManager (document-backed cross-replica leases)', () => {
  // probe: V2-01-C (Astra v6 P0 #3 cross-replica existing-owner refresh probe)
  it('refresh returns false and never overwrites when replica B replaces expired owner A before A refreshes', async () => {
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    // Separate InMemoryCache instances — NO shared cache lock between replicas.
    const mgrA = new ConcurrencyManager(new InMemoryCache(), logger, { docs });
    const mgrB = new ConcurrencyManager(new InMemoryCache(), logger, { docs });

    expect(await mgrA.acquire('deploy', 'run-A', { ttlMs: 500 })).toBe(true);
    expect(await mgrA.getActiveRun('deploy')).toBe('run-A');

    // Inject expiry of A's lease + replacement acquisition by B right before A's refresh updateOne commits.
    const originalUpdateOne = docs.updateOne.bind(docs);
    let injected = false;
    docs.updateOne = async (collection, filter, update, options) => {
      if (
        !injected
        && collection === 'workflow_concurrency_leases'
        && (filter as { owner?: unknown }).owner === 'run-A'
      ) {
        injected = true;
        // Simulate A's lease expiring
        await originalUpdateOne(
          collection,
          { group: 'deploy', owner: 'run-A' } as never,
          { $set: { expiresAtMs: Date.now() - 10 } } as never,
        );
        // Replica B takes over the expired lease
        expect(await mgrB.acquire('deploy', 'run-B', { ttlMs: 5_000 })).toBe(true);
      }
      return originalUpdateOne(collection, filter, update, options);
    };

    try {
      const refreshed = await mgrA.refresh('deploy', 'run-A', { ttlMs: 5_000 });
      expect(injected).toBe(true);
      expect(refreshed).toBe(false);
      expect(await mgrA.getActiveRun('deploy')).toBe('run-B');
      expect(await mgrB.getActiveRun('deploy')).toBe('run-B');
    } finally {
      docs.updateOne = originalUpdateOne;
    }
  });

  it('supports atomic acquire, refresh, replace, release, expiry, and scope isolation across separate managers', async () => {
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const mgrA = new ConcurrencyManager(new InMemoryCache(), logger, { docs, scope: 'proj-1' });
    const mgrB = new ConcurrencyManager(new InMemoryCache(), logger, { docs, scope: 'proj-1' });
    const mgrOtherScope = new ConcurrencyManager(new InMemoryCache(), logger, { docs, scope: 'proj-2' });

    expect(await mgrA.acquire('grp', 'run-1', { ttlMs: 5_000 })).toBe(true);
    expect(await mgrB.acquire('grp', 'run-2', { ttlMs: 5_000 })).toBe(false);
    // Different scope is independent even on the same docs instance
    expect(await mgrOtherScope.acquire('grp', 'run-other', { ttlMs: 5_000 })).toBe(true);

    // Owner refresh succeeds
    expect(await mgrA.refresh('grp', 'run-1', { ttlMs: 5_000 })).toBe(true);
    // Non-owner refresh fails
    expect(await mgrB.refresh('grp', 'run-2', { ttlMs: 5_000 })).toBe(false);

    // Non-matching replace fails
    expect(await mgrB.replace('grp', 'wrong-owner', 'run-2')).toEqual({
      replaced: false,
      previousRunId: 'run-1',
    });
    // Matching replace succeeds
    expect(await mgrB.replace('grp', 'run-1', 'run-2')).toEqual({
      replaced: true,
      previousRunId: 'run-1',
    });
    expect(await mgrA.getActiveRun('grp')).toBe('run-2');

    // Wrong owner cannot release
    await mgrA.release('grp', 'run-1');
    expect(await mgrB.getActiveRun('grp')).toBe('run-2');

    // Owner release clears lease
    await mgrB.release('grp', 'run-2');
    expect(await mgrA.getActiveRun('grp')).toBeNull();
    expect(await mgrOtherScope.getActiveRun('grp')).toBe('run-other');
  });

  it('consults canTakeoverExpired before overwriting an expired foreign lease and allows same-owner reacquire', async () => {
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const activeRuns = new Set<string>(['run-A']);
    const mgr = new ConcurrencyManager(new InMemoryCache(), logger, {
      docs,
      canTakeoverExpired: async (ownerRunId) => !activeRuns.has(ownerRunId),
    });

    expect(await mgr.acquire('grp', 'run-A', { ttlMs: 500 })).toBe(true);
    // Force expiry while run-A is still active
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: 'grp', owner: 'run-A' },
      { $set: { expiresAtMs: Date.now() - 10 } },
    );

    // Foreign takeover blocked while run-A is active
    expect(await mgr.acquire('grp', 'run-B', { ttlMs: 5_000 })).toBe(false);
    // Same owner can re-acquire its own expired lease
    expect(await mgr.acquire('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);

    // Expire again and mark run-A inactive: takeover now succeeds
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: 'grp', owner: 'run-A' },
      { $set: { expiresAtMs: Date.now() - 10 } },
    );
    activeRuns.delete('run-A');
    expect(await mgr.acquire('grp', 'run-B', { ttlMs: 5_000 })).toBe(true);
    expect(await mgr.getActiveRun('grp')).toBe('run-B');
  });

  // probe: V2-01-C (Astra v8 P1-1 renew-only must never resurrect missing lease)
  it('refreshExisting returns false when lease is missing or owned by another run', async () => {
    const docs = createInMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const mgr = new ConcurrencyManager(new InMemoryCache(), logger, { docs });

    // Missing lease must never be created by refreshExisting
    expect(await mgr.refreshExisting('grp', 'run-A', { ttlMs: 5_000 })).toBe(false);
    expect(await mgr.getActiveRun('grp')).toBeNull();

    // Active owner refreshes successfully
    expect(await mgr.acquire('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);
    expect(await mgr.refreshExisting('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);
    // Foreign owner is rejected
    expect(await mgr.refreshExisting('grp', 'run-B', { ttlMs: 5_000 })).toBe(false);

    // Released lease must stay absent after refreshExisting
    await mgr.release('grp', 'run-A');
    expect(await mgr.refreshExisting('grp', 'run-A', { ttlMs: 5_000 })).toBe(false);
    expect(await mgr.getActiveRun('grp')).toBeNull();
  });

  // probe: V2-01-C (Astra v8 §4 cache-only managers over shared store via distinct facades)
  it('prevents stale refresh from overwriting new owner across separate ICache facade objects', async () => {
    const shared = new InMemoryCache();
    const logger = new NoOpLogger();
    const makeFacade = (target: ICache): ICache => ({
      get: (key) => target.get(key),
      set: (key, value, ttl) => target.set(key, value, ttl),
      delete: (key) => target.delete(key),
      clear: (pattern) => target.clear(pattern),
      zadd: (key, score, member) => target.zadd(key, score, member),
      zrangebyscore: (key, min, max) => target.zrangebyscore(key, min, max),
      zrem: (key, member) => target.zrem(key, member),
      setIfNotExists: (key, value, ttl) => target.setIfNotExists(key, value, ttl),
      refreshIfEquals: (key, expected, ttl) => target.refreshIfEquals!(key, expected, ttl),
    });

    const mgrA = new ConcurrencyManager(makeFacade(shared), logger);
    const mgrB = new ConcurrencyManager(makeFacade(shared), logger);

    expect(await mgrA.acquire('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);

    // Simulate B taking over ownership after A's lease expired / was replaced
    await shared.set('kb:concurrency:grp', 'run-B', 5_000);

    // Separate facade A must NOT overwrite B during either refresh or refreshExisting
    expect(await mgrA.refresh('grp', 'run-A', { ttlMs: 5_000 })).toBe(false);
    expect(await mgrA.refreshExisting('grp', 'run-A', { ttlMs: 5_000 })).toBe(false);
    expect(await mgrA.getActiveRun('grp')).toBe('run-B');
    expect(await mgrB.getActiveRun('grp')).toBe('run-B');

    // Released key must NOT be resurrected by refreshExisting in cache mode
    await mgrB.release('grp', 'run-B');
    expect(await mgrB.refreshExisting('grp', 'run-B', { ttlMs: 5_000 })).toBe(false);
    expect(await mgrB.getActiveRun('grp')).toBeNull();
  });

  // probe: V2-01-C (Astra v9 §4 stale release must preserve B's replacement lease via deleteIfEquals)
  it('preserves replacement lease when stale release runs after B acquires via deleteIfEquals', async () => {
    const shared = new InMemoryCache();
    const logger = new NoOpLogger();
    const scopedA = new ProjectScopedCache(shared, 'proj-shared');
    const scopedB = new ProjectScopedCache(shared, 'proj-shared');

    expect(typeof scopedA.refreshIfEquals).toBe('function');
    expect(typeof scopedA.deleteIfEquals).toBe('function');

    const mgrA = new ConcurrencyManager(scopedA, logger);
    const mgrB = new ConcurrencyManager(scopedB, logger);

    expect(await mgrA.acquire('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);

    // Pause A's release right before deleteIfEquals executes so B acquires first.
    let markPaused!: () => void;
    const releasePaused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    let resumeRelease!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      resumeRelease = resolve;
    });
    const origDeleteIfEquals = shared.deleteIfEquals.bind(shared);
    let intercepted = false;
    shared.deleteIfEquals = async (key, expected) => {
      if (!intercepted && expected === 'run-A') {
        intercepted = true;
        markPaused();
        await releaseGate;
      }
      return origDeleteIfEquals(key, expected);
    };

    const releasePromise = mgrA.release('grp', 'run-A');
    await releasePaused;

    // Simulate A's lease expiring and B taking ownership before A's stale delete executes.
    await scopedB.set('kb:concurrency:grp', 'run-B', 5_000);
    expect(await mgrB.getActiveRun('grp')).toBe('run-B');

    resumeRelease();
    await releasePromise;
    expect(intercepted).toBe(true);
    expect(await mgrB.getActiveRun('grp')).toBe('run-B');
    expect(await mgrA.getActiveRun('grp')).toBe('run-B');
  });

  // probe: V2-01-C (Astra v9 §4 ProjectScopedCache leaves optional atomic methods undefined when absent)
  it('ProjectScopedCache leaves refreshIfEquals, deleteIfEquals, and replaceIfEquals undefined when underlying cache lacks them', () => {
    const basicCache = new MockCache();
    const scoped = new ProjectScopedCache(basicCache, 'proj-basic');
    expect(scoped.refreshIfEquals).toBeUndefined();
    expect(scoped.deleteIfEquals).toBeUndefined();
    expect(scoped.replaceIfEquals).toBeUndefined();
  });

  // probe: V2-01-C (Astra v10 §4 stale cache replace must preserve B's replacement lease via replaceIfEquals)
  it('preserves replacement lease when stale replace(A -> C) runs after B acquires via replaceIfEquals', async () => {
    const shared = new InMemoryCache();
    const logger = new NoOpLogger();
    const scopedA = new ProjectScopedCache(shared, 'proj-shared');
    const scopedB = new ProjectScopedCache(shared, 'proj-shared');

    expect(typeof scopedA.replaceIfEquals).toBe('function');

    const mgrA = new ConcurrencyManager(scopedA, logger);
    const mgrB = new ConcurrencyManager(scopedB, logger);

    expect(await mgrA.acquire('grp', 'run-A', { ttlMs: 5_000 })).toBe(true);

    // Pause A's replace right before replaceIfEquals executes so B acquires first.
    let markPaused!: () => void;
    const replacePaused = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    let resumeReplace!: () => void;
    const replaceGate = new Promise<void>((resolve) => {
      resumeReplace = resolve;
    });
    const origReplaceIfEquals = shared.replaceIfEquals.bind(shared);
    let intercepted = false;
    shared.replaceIfEquals = async (key, expected, next, ttl) => {
      if (!intercepted && expected === 'run-A' && next === 'run-C') {
        intercepted = true;
        markPaused();
        await replaceGate;
      }
      return origReplaceIfEquals(key, expected, next, ttl);
    };

    const replacePromise = mgrA.replace('grp', 'run-A', 'run-C', { ttlMs: 5_000 });
    await replacePaused;

    await mgrA.release('grp', 'run-A');
    expect(await mgrB.acquire('grp', 'run-B', { ttlMs: 5_000 })).toBe(true);

    resumeReplace();
    const result = await replacePromise;
    expect(intercepted).toBe(true);
    expect(result).toEqual({ replaced: false, previousRunId: 'run-B' });
    expect(await mgrB.getActiveRun('grp')).toBe('run-B');
    expect(await mgrA.getActiveRun('grp')).toBe('run-B');
  });

  // probe: V2-01-C (Astra v10 §4 cache-mode replace(null -> run) acquires cleanly via setIfNotExists)
  it('supports replace(null -> run) and matching replace(A -> C) when replaceIfEquals is present', async () => {
    const shared = new InMemoryCache();
    const scoped = new ProjectScopedCache(shared, 'proj-replace');
    const mgr = new ConcurrencyManager(scoped, new NoOpLogger());

    expect(await mgr.replace('grp', null, 'run-A', { ttlMs: 5_000 })).toEqual({
      replaced: true,
      previousRunId: null,
    });
    expect(await mgr.replace('grp', null, 'run-B', { ttlMs: 5_000 })).toEqual({
      replaced: false,
      previousRunId: 'run-A',
    });
    expect(await mgr.replace('grp', 'run-A', 'run-C', { ttlMs: 5_000 })).toEqual({
      replaced: true,
      previousRunId: 'run-A',
    });
    expect(await mgr.getActiveRun('grp')).toBe('run-C');
  });

  // probe: V2-01-C (Astra v11 P1-4 empty-group acquisition must be atomic across distinct wrappers)
  it('grants strictly one winner for concurrent replace(null -> run) and acquire() across distinct ProjectScopedCache wrappers', async () => {
    const shared = new InMemoryCache();
    const mgrA = new ConcurrencyManager(new ProjectScopedCache(shared, 'proj-empty-race'), new NoOpLogger());
    const mgrB = new ConcurrencyManager(new ProjectScopedCache(shared, 'proj-empty-race'), new NoOpLogger());

    const replaceResults = await Promise.all([
      mgrA.replace('grp-replace', null, 'run-A', { ttlMs: 5_000 }),
      mgrB.replace('grp-replace', null, 'run-B', { ttlMs: 5_000 }),
    ]);
    const replaceWinners = replaceResults.filter((r) => r.replaced);
    const replaceLosers = replaceResults.filter((r) => !r.replaced);
    expect(replaceWinners).toHaveLength(1);
    expect(replaceLosers).toHaveLength(1);
    expect(replaceWinners[0]?.previousRunId).toBeNull();
    const replaceWinnerOwner = replaceResults[0]?.replaced ? 'run-A' : 'run-B';
    expect(replaceLosers[0]?.previousRunId).toBe(replaceWinnerOwner);
    expect(await mgrA.getActiveRun('grp-replace')).toBe(replaceWinnerOwner);
    expect(await mgrB.getActiveRun('grp-replace')).toBe(replaceWinnerOwner);

    const acquireResults = await Promise.all([
      mgrA.acquire('grp-acquire', 'run-A', { ttlMs: 5_000 }),
      mgrB.acquire('grp-acquire', 'run-B', { ttlMs: 5_000 }),
    ]);
    expect(acquireResults.filter(Boolean)).toHaveLength(1);
    expect(acquireResults.filter((ok) => !ok)).toHaveLength(1);
    const acquireWinnerOwner = acquireResults[0] ? 'run-A' : 'run-B';
    expect(await mgrA.getActiveRun('grp-acquire')).toBe(acquireWinnerOwner);
    expect(await mgrB.getActiveRun('grp-acquire')).toBe(acquireWinnerOwner);
  });
});
