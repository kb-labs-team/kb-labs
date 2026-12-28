import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import { validateRollbackReceipt } from '../../scripts/release/release-train-manifest.mjs';
import {
  POINTER_NAMES,
  PROMOTION_RESULT_SCHEMA,
  ROLLBACK_SLA_MS,
  SNAPSHOT_SCHEMA,
  promoteAtomically,
  rollbackFromSnapshot,
  verifyFourWayParity,
} from './atomic-promote-pointers.mjs';

const scriptPath = fileURLToPath(new URL('./atomic-promote-pointers.mjs', import.meta.url));
const workflowRaw = readFileSync(
  new URL('../../.github/workflows/release-promote-rollback.yml', import.meta.url),
  'utf8',
);

function makeDigests(seedChar) {
  return Object.fromEntries(IMAGE_NAMES.map((name, idx) => [name, `sha256:${seedChar}${String(idx).padStart(63, '0')}`]));
}

function makePointers(version, indexSeed, imageSeed) {
  return {
    binaries: {
      tag: `v${version}-binaries`,
      version,
      indexDigest: `sha256:${indexSeed.repeat(64)}`,
    },
    npm: {
      version,
      tag: 'latest',
    },
    api: {
      version,
      releaseTag: `v${version}-binaries`,
      indexDigest: `sha256:${indexSeed.repeat(64)}`,
    },
    ghcr: {
      version,
      digests: makeDigests(imageSeed),
    },
  };
}

function makeTarget(version = '1.8.0', indexSeed = 'b', imageSeed = '2') {
  return {
    version,
    channel: 'stable',
    releaseTag: `v${version}-binaries`,
    indexDigest: `sha256:${indexSeed.repeat(64)}`,
    imageDigests: makeDigests(imageSeed),
    trainId: `platform-${version}-aaaaaaa`,
    previousTrainId: 'platform-1.7.0-bbbbbbb',
  };
}

function makeInMemoryAdapter(initialPointers, options = {}) {
  const state = structuredClone(initialPointers);
  const mutations = [];
  return {
    state,
    mutations,
    async readCurrentPointers() {
      return structuredClone(state);
    },
    async verifyCandidateTargets(target) {
      if (options.preflightResult) return options.preflightResult(target);
      return { ok: true, errors: [], verified: [...POINTER_NAMES] };
    },
    async updatePointer(name, nextValue) {
      mutations.push({ action: 'update', name, version: nextValue.version });
      if (options.onUpdate) {
        const res = await options.onUpdate(name, nextValue, state, mutations);
        if (res === 'skip-mutate') return;
      }
      if (name === 'binaries') {
        state.binaries = {
          tag: nextValue.releaseTag ?? nextValue.tag,
          version: nextValue.version,
          indexDigest: nextValue.indexDigest,
        };
      } else if (name === 'npm') {
        state.npm = { version: nextValue.version, tag: nextValue.tag ?? 'latest' };
      } else if (name === 'api') {
        state.api = {
          version: nextValue.version,
          releaseTag: nextValue.releaseTag,
          indexDigest: nextValue.indexDigest,
        };
      } else if (name === 'ghcr') {
        state.ghcr = {
          version: nextValue.version,
          digests: structuredClone(nextValue.imageDigests ?? nextValue.digests),
        };
      }
    },
  };
}

// case: S-467.4
test('happy-path 2-phase promotion verifies preflight, saves snapshot, advances binaries last, and passes 4-way parity', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');
  const adapter = makeInMemoryAdapter(prev);
  let snapshotSavedBeforeMutation = false;

  const result = await promoteAtomically({
    target,
    adapter,
    onSnapshotSaved: (snap) => {
      assert.equal(adapter.mutations.length, 0, 'snapshot must be persisted before any pointer mutation');
      assert.equal(snap.schema, SNAPSHOT_SCHEMA);
      assert.deepEqual(snap.previous, prev);
      snapshotSavedBeforeMutation = true;
    },
  });

  assert.equal(snapshotSavedBeforeMutation, true);
  assert.equal(result.schema, PROMOTION_RESULT_SCHEMA);
  assert.equal(result.status, 'promoted');
  assert.equal(result.promoted, true);
  assert.equal(result.mutated, true);
  assert.equal(result.parity.ok, true);
  assert.equal(result.rollback, null);
  assert.deepEqual(
    adapter.mutations.map((m) => m.name),
    ['npm', 'ghcr', 'api', 'binaries'],
    'binaries pointer must always advance last',
  );
  assert.equal(verifyFourWayParity(adapter.state, target).ok, true);
});

// case: S-467.4
test('Phase 1 pre-flight mismatch aborts before ANY pointer mutation', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');
  const adapter = makeInMemoryAdapter(prev, {
    preflightResult: async () => ({
      ok: false,
      errors: ['ghcr: kb-gateway digest conflict'],
      verified: ['binaries', 'npm', 'api'],
    }),
  });

  const result = await promoteAtomically({ target, adapter });
  assert.equal(result.status, 'aborted-preflight');
  assert.equal(result.promoted, false);
  assert.equal(result.mutated, false);
  assert.equal(result.phase, 1);
  assert.equal(adapter.mutations.length, 0);
  assert.deepEqual(adapter.state, prev);
  assert.match(result.errors[0], /digest conflict/);
});

// case: S-467.5
test('Phase 2 partial update failure triggers automatic rollback restoring previous 4-way parity', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');
  let failedOnce = false;
  const adapter = makeInMemoryAdapter(prev, {
    onUpdate: async (name) => {
      if (name === 'api' && !failedOnce) {
        failedOnce = true;
        throw new Error('api.kblabs.ru returned HTTP 502');
      }
    },
  });

  const result = await promoteAtomically({ target, adapter });
  assert.equal(result.status, 'rolled-back');
  assert.equal(result.promoted, false);
  assert.equal(result.mutated, true);
  assert.equal(result.rollback.status, 'completed');
  assert.equal(result.rollback.parity.ok, true);
  assert.deepEqual(adapter.state, prev);
  assert.deepEqual(validateRollbackReceipt(result.rollback.receipt), { valid: true, errors: [] });
});

// case: S-467.5
test('Phase 2 post-promotion parity mismatch triggers automatic rollback', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');
  let corrupted = false;
  const adapter = makeInMemoryAdapter(prev, {
    onUpdate: async (name, _next, state) => {
      if (name === 'binaries' && !corrupted) {
        corrupted = true;
        state.npm.version = '1.7.0'; // simulate stale npm CDN mismatch
        return 'skip-mutate';
      }
    },
  });

  const result = await promoteAtomically({ target, adapter });
  assert.equal(result.status, 'rolled-back');
  assert.equal(result.promoted, false);
  assert.equal(result.rollback.status, 'completed');
  assert.deepEqual(adapter.state, prev);
});

// case: S-467.5
test('rollback failure during automatic recovery reports explicit partial state and recovery snapshot', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');
  const adapter = makeInMemoryAdapter(prev, {
    onUpdate: async (name, nextValue) => {
      if (name === 'api' && nextValue.version === '1.8.0') {
        throw new Error('api update timed out');
      }
      if (name === 'ghcr' && nextValue.version === '1.7.0') {
        throw new Error('ghcr rollback permission denied');
      }
    },
  });

  const result = await promoteAtomically({ target, adapter, snapshotPath: '/tmp/recovery-snap.json' });
  assert.equal(result.status, 'partial-failure-rollback-incomplete');
  assert.equal(result.promoted, false);
  assert.equal(result.rollback.status, 'partial');
  assert.equal(result.rollback.ok, false);
  assert.ok(result.rollback.failedPointers.some((f) => f.pointer === 'ghcr'));
  assert.equal(result.rollback.snapshotPath, '/tmp/recovery-snap.json');
  assert.equal(result.snapshot.schema, SNAPSHOT_SCHEMA);
  assert.deepEqual(validateRollbackReceipt(result.rollback.receipt), { valid: true, errors: [] });
});

// case: S-467.6
test('standalone rollback reverts all 4 pointers in reverse order within 2 min SLA and flags SLA breach', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const current = makePointers('1.8.0', 'b', '2');
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    snapshotId: 'snap-1.8.0-1',
    channel: 'stable',
    capturedAt: '2026-12-28T23:00:00.000Z',
    targetVersion: '1.8.0',
    targetReleaseTag: 'v1.8.0-binaries',
    targetIndexDigest: `sha256:${'b'.repeat(64)}`,
    targetImageDigests: makeDigests('2'),
    previous: prev,
  };

  let clock = 0;
  const adapter = makeInMemoryAdapter(current);
  const okRollback = await rollbackFromSnapshot({
    snapshot,
    adapter,
    reason: 'Post-release smoke alert',
    trainId: 'platform-1.8.0-aaaaaaa',
    targetTrainId: 'platform-1.7.0-bbbbbbb',
    now: () => (clock += 1000),
  });
  assert.equal(okRollback.status, 'completed');
  assert.equal(okRollback.ok, true);
  assert.equal(okRollback.withinSla, true);
  assert.equal(okRollback.slaMs, ROLLBACK_SLA_MS);
  assert.deepEqual(adapter.mutations.map((m) => m.name), ['binaries', 'api', 'ghcr', 'npm']);
  assert.deepEqual(adapter.state, prev);
  assert.deepEqual(validateRollbackReceipt(okRollback.receipt), { valid: true, errors: [] });

  let slowClock = 0;
  const slowAdapter = makeInMemoryAdapter(current);
  const slowRollback = await rollbackFromSnapshot({
    snapshot,
    adapter: slowAdapter,
    reason: 'Slow rollback drill',
    now: () => {
      const t = slowClock;
      slowClock += 125_000;
      return t;
    },
  });
  assert.equal(slowRollback.status, 'completed-sla-exceeded');
  assert.equal(slowRollback.ok, false);
  assert.equal(slowRollback.withinSla, false);
  assert.equal(slowRollback.slaExceeded, true);
});

// case: S-467.6
test('CLI rollback dry-run emits valid kb.release-train-rollback/1 receipt and workflow enforces pinned actions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-atomic-promote-'));
  try {
    const snapPath = join(dir, 'snapshot.json');
    const receiptPath = join(dir, 'receipt.json');
    writeFileSync(
      snapPath,
      JSON.stringify({
        schema: SNAPSHOT_SCHEMA,
        snapshotId: 'snap-1.8.0-dry',
        channel: 'stable',
        capturedAt: '2026-12-28T23:00:00.000Z',
        targetVersion: '1.8.0',
        targetReleaseTag: 'v1.8.0-binaries',
        targetIndexDigest: `sha256:${'b'.repeat(64)}`,
        targetImageDigests: makeDigests('2'),
        previous: makePointers('1.7.0', 'a', '1'),
      }),
    );
    execFileSync(process.execPath, [
      scriptPath,
      'rollback',
      '--snapshot', snapPath,
      '--reason', 'dry-run drill',
      '--receipt-out', receiptPath,
      '--dry-run',
    ]);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.retainedImmutableArtifacts, true);
    assert.deepEqual(validateRollbackReceipt(receipt), { valid: true, errors: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /^on:\n  workflow_dispatch:/m);
  assert.match(workflowRaw, /\n  workflow_call:\n/);
  assert.match(workflowRaw, /atomic-promote-pointers\.mjs/);
  assert.doesNotMatch(workflowRaw, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/);
  const usesRefs = [...workflowRaw.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 2);
  for (const ref of usesRefs) {
    assert.match(ref, /^[^@]+@[a-f0-9]{40}$/, `unpinned action: ${ref}`);
  }
  const runMatches = workflowRaw.matchAll(/        run: \|\n((?:          .*\n|\n)*)/g);
  for (const match of runMatches) {
    assert.doesNotMatch(match[1], /\$\{\{/, 'run script must not interpolate ${{ directly');
  }
});
