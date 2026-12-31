import assert from 'node:assert/strict';
import test from 'node:test';
import { pruneGitHubCaches, selectCachesToPrune } from './prune-gh-caches.mjs';

const NOW = Date.parse('2026-12-31T00:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();

test('selectCachesToPrune keeps newest 2 master CAS seeds and prunes older ones', () => {
  const caches = [
    { id: 1, key: 'devkit-cas-Linux-X64-abc-trusted-master-build-only-v1-sha1', ref: 'refs/heads/master', size_in_bytes: 1_100_000_000, created_at: hoursAgo(1) },
    { id: 2, key: 'devkit-cas-Linux-X64-abc-trusted-master-build-only-v1-sha2', ref: 'refs/heads/master', size_in_bytes: 1_100_000_000, created_at: hoursAgo(3) },
    { id: 3, key: 'devkit-cas-Linux-X64-abc-trusted-master-build-only-v1-sha3', ref: 'refs/heads/master', size_in_bytes: 1_100_000_000, created_at: hoursAgo(6) },
    { id: 4, key: 'devkit-cas-Linux-X64-abc-trusted-master-build-only-v1-sha4', ref: 'refs/heads/master', size_in_bytes: 1_100_000_000, created_at: hoursAgo(12) },
  ];
  const plan = selectCachesToPrune(caches, { nowMs: NOW, keepMasterCas: 2 });
  assert.deepEqual(plan.map((p) => p.id), [3, 4]);
  assert.ok(plan.every((p) => p.reason === 'old-master-cas-seed'));
});

test('selectCachesToPrune deletes stale PR/queue CAS caches and protects recent ones', () => {
  const caches = [
    { id: 10, key: 'devkit-cas-Linux-X64-abc-pr-affected-1-sha', ref: 'refs/pull/100/merge', size_in_bytes: 1_100_000_000, created_at: hoursAgo(1), last_accessed_at: hoursAgo(0.5) },
    { id: 11, key: 'devkit-cas-Linux-X64-abc-pr-affected-2-sha', ref: 'refs/pull/101/merge', size_in_bytes: 1_100_000_000, created_at: hoursAgo(4), last_accessed_at: hoursAgo(3) },
    { id: 12, key: 'devkit-cas-Linux-X64-abc-custom-ns-sha', ref: 'refs/heads/gh-readonly-queue/master/pr-99-abc', size_in_bytes: 1_100_000_000, created_at: hoursAgo(5), last_accessed_at: hoursAgo(4) },
    { id: 13, key: 'devkit-cas-Linux-X64-abc-custom-ns-sha', ref: 'refs/heads/gh-readonly-queue/master/pr-100-def', size_in_bytes: 1_100_000_000, created_at: hoursAgo(0.5), last_accessed_at: hoursAgo(0.5) },
    { id: 14, key: 'node-cache-Linux-x64-pnpm-abc', ref: 'refs/heads/master', size_in_bytes: 180_000_000, created_at: hoursAgo(24), last_accessed_at: hoursAgo(24) },
  ];
  const plan = selectCachesToPrune(caches, { nowMs: NOW, maxStalePrCasAgeHours: 2 });
  assert.deepEqual(plan.map((p) => p.id), [11, 12]);
  assert.ok(plan.every((p) => p.reason === 'stale-pr-or-queue-cas'));
});

test('selectCachesToPrune keeps newest 6 setup-go caches by last_accessed_at', () => {
  const caches = Array.from({ length: 8 }, (_, idx) => ({
    id: 100 + idx,
    key: `setup-go-Linux-x64-go-${idx}`,
    ref: 'refs/heads/master',
    size_in_bytes: 60_000_000,
    created_at: hoursAgo(20 - idx),
    last_accessed_at: hoursAgo(idx + 1),
  }));
  const plan = selectCachesToPrune(caches, { nowMs: NOW, keepGoCaches: 6 });
  assert.deepEqual(plan.map((p) => p.id), [106, 107]);
  assert.ok(plan.every((p) => p.reason === 'old-setup-go-cache'));
});

test('pruneGitHubCaches supports dryRun and treats DELETE 404 as already evicted', async () => {
  const listPayload = {
    actions_caches: [
      { id: 1, key: 'devkit-cas-Linux-X64-a-trusted-master-build-only-v1-1', ref: 'refs/heads/master', size_in_bytes: 1_000_000, created_at: hoursAgo(1) },
      { id: 2, key: 'devkit-cas-Linux-X64-a-trusted-master-build-only-v1-2', ref: 'refs/heads/master', size_in_bytes: 2_000_000, created_at: hoursAgo(2) },
      { id: 3, key: 'devkit-cas-Linux-X64-a-trusted-master-build-only-v1-3', ref: 'refs/heads/master', size_in_bytes: 3_000_000, created_at: hoursAgo(3) },
      { id: 4, key: 'devkit-cas-Linux-X64-a-trusted-master-build-only-v1-4', ref: 'refs/heads/master', size_in_bytes: 4_000_000, created_at: hoursAgo(4) },
    ],
  };

  const dryCalls = [];
  const dryResult = await pruneGitHubCaches({
    repo: 'o/r',
    token: 'tok',
    dryRun: true,
    nowMs: NOW,
    fetchImpl: async (url, init) => {
      dryCalls.push({ method: init.method ?? 'GET', url });
      return { ok: true, status: 200, json: async () => listPayload };
    },
  });
  assert.equal(dryResult.planned, 2);
  assert.equal(dryResult.deleted, 0);
  assert.equal(dryResult.plannedMb, 7);
  assert.equal(dryCalls.length, 1);

  const deleteMethods = [];
  const liveResult = await pruneGitHubCaches({
    repo: 'o/r',
    token: 'tok',
    dryRun: false,
    nowMs: NOW,
    sleepImpl: async () => {},
    fetchImpl: async (url, init) => {
      const method = init.method ?? 'GET';
      deleteMethods.push(`${method} ${url}`);
      if (method === 'GET') return { ok: true, status: 200, json: async () => listPayload };
      if (url.endsWith('/3')) return { ok: false, status: 404, text: async () => 'gone' };
      return { ok: true, status: 204 };
    },
  });
  assert.equal(liveResult.planned, 2);
  assert.equal(liveResult.deleted, 1);
  assert.equal(liveResult.alreadyEvicted, 1);
  assert.equal(liveResult.deletedMb, 4);
  assert.equal(deleteMethods.filter((m) => m.startsWith('DELETE ')).length, 2);
});
