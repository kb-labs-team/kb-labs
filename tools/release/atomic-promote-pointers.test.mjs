import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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
  createProductionPointerAdapter,
  promoteAtomically,
  rollbackFromSnapshot,
  verifyFourWayParity,
} from './atomic-promote-pointers.mjs';

const scriptPath = fileURLToPath(new URL('./atomic-promote-pointers.mjs', import.meta.url));
const workflowRaw = readFileSync(
  new URL('../../.github/workflows/release-promote-rollback.yml', import.meta.url),
  'utf8',
);
const releaseTrainRaw = readFileSync(
  new URL('../../.github/workflows/release-train.yml', import.meta.url),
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
test('happy-path 2-phase promotion verifies preflight, persists snapshot durably, advances binaries last, and passes 4-way parity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-snap-'));
  try {
    const snapPath = join(dir, 'pointer-snapshot.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');
    const adapter = makeInMemoryAdapter(prev);
    let snapshotSavedBeforeMutation = false;

    const result = await promoteAtomically({
      target,
      adapter,
      snapshotPath: snapPath,
      onSnapshotSaved: (snap) => {
        assert.equal(adapter.mutations.length, 0, 'snapshot must be persisted before any pointer mutation');
        assert.equal(snap.schema, SNAPSHOT_SCHEMA);
        assert.equal(snap.simulated, false);
        assert.deepEqual(snap.previous, prev);
        assert.equal(JSON.parse(readFileSync(snapPath, 'utf8')).simulated, false);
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
    assert.deepEqual(adapter.mutations.map((m) => m.name), ['npm', 'ghcr', 'api', 'binaries']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
test('Phase 1 aborts before mutation on malformed previous pointers, preflight mismatch, or snapshot write failure', async () => {
  const badPrev = makePointers('1.7.0', 'a', '1');
  badPrev.ghcr.digests['kb-gateway'] = 'not-a-digest';
  const badAdapter = makeInMemoryAdapter(badPrev);
  const badRes = await promoteAtomically({ target: makeTarget(), adapter: badAdapter });
  assert.equal(badRes.status, 'aborted-preflight');
  assert.equal(badRes.mutated, false);
  assert.equal(badAdapter.mutations.length, 0);

  const prev = makePointers('1.7.0', 'a', '1');
  const mismatchAdapter = makeInMemoryAdapter(prev, {
    preflightResult: async () => ({
      ok: false,
      errors: ['ghcr: kb-gateway digest conflict'],
      verified: ['binaries', 'npm', 'api'],
    }),
  });
  const mismatchRes = await promoteAtomically({ target: makeTarget(), adapter: mismatchAdapter });
  assert.equal(mismatchRes.status, 'aborted-preflight');
  assert.equal(mismatchRes.mutated, false);
  assert.equal(mismatchAdapter.mutations.length, 0);

  const unwritableDir = mkdtempSync(join(tmpdir(), 'kb-snap-dir-'));
  try {
    const adapter = makeInMemoryAdapter(prev);
    // Passing an existing directory as snapshotPath guarantees durable write fails.
    const snapFailRes = await promoteAtomically({
      target: makeTarget(),
      adapter,
      snapshotPath: unwritableDir,
    });
    assert.equal(snapFailRes.status, 'aborted-snapshot-write');
    assert.equal(snapFailRes.mutated, false);
    assert.equal(adapter.mutations.length, 0);
  } finally {
    rmSync(unwritableDir, { recursive: true, force: true });
  }
});

// case: S-467.5
test('rollback derives restoredPointers strictly from live readback and keeps slow-but-complete rollback as rolled-back', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const target = makeTarget('1.8.0', 'b', '2');

  // Silent no-op write on `npm` during rollback must be reported as failed via readback!
  const silentFailAdapter = makeInMemoryAdapter(prev, {
    onUpdate: async (name, nextValue) => {
      if (name === 'api' && nextValue.version === '1.8.0') {
        throw new Error('api update timed out');
      }
      if (name === 'npm' && nextValue.version === '1.7.0') {
        return 'skip-mutate'; // pretends write succeeded, live state remains 1.8.0!
      }
    },
  });
  const silentRes = await promoteAtomically({ target, adapter: silentFailAdapter, snapshotPath: '/tmp/recovery.json' });
  assert.equal(silentRes.status, 'partial-failure-rollback-incomplete');
  assert.equal(silentRes.rollback.restorationComplete, false);
  assert.ok(silentRes.rollback.failedPointers.some((f) => f.pointer === 'npm'));
  assert.ok(!silentRes.rollback.restoredPointers.includes('npm'));
  assert.deepEqual(validateRollbackReceipt(silentRes.rollback.receipt), { valid: true, errors: [] });

  // Slow-but-complete rollback must NOT be misclassified as partial-failure-rollback-incomplete!
  let clock = 0;
  const slowAdapter = makeInMemoryAdapter(prev, {
    onUpdate: async (name, nextValue) => {
      if (name === 'binaries' && nextValue.version === '1.8.0') {
        throw new Error('binaries upload 502');
      }
    },
  });
  const slowRes = await promoteAtomically({
    target,
    adapter: slowAdapter,
    now: () => {
      const t = clock;
      clock += 130_000;
      return t;
    },
  });
  assert.equal(slowRes.status, 'rolled-back');
  assert.equal(slowRes.rollback.status, 'completed-sla-exceeded');
  assert.equal(slowRes.rollback.restorationComplete, true);
  assert.equal(slowRes.rollback.slaMet, false);
  assert.equal(slowRes.rollback.slaExceeded, true);
  assert.deepEqual(slowAdapter.state, prev);
});

// case: S-467.4
// case: S-467.5
test('production pointer adapter executes real HTTP GET/PUT and CLI commands against loopback API server', async () => {
  const indexBytesPrev = Buffer.from('{"platforms":[{"version":"1.7.0"}]}\n');
  const indexBytesNext = Buffer.from('{"platforms":[{"version":"1.8.0"}]}\n');
  const digestPrev = `sha256:${createHash('sha256').update(indexBytesPrev).digest('hex')}`;
  const digestNext = `sha256:${createHash('sha256').update(indexBytesNext).digest('hex')}`;
  const imageDigestsPrev = makeDigests('1');
  const imageDigestsNext = makeDigests('2');

  const state = {
    api: {
      channel: 'stable',
      version: '1.7.0',
      releaseTag: 'v1.7.0-binaries',
      indexDigest: digestPrev.slice('sha256:'.length),
    },
    binaries: {
      schema: 2,
      channel: 'stable',
      tag: 'v1.7.0-binaries',
      version: '1.7.0',
      indexDigest: digestPrev.slice('sha256:'.length),
    },
    npm: '1.7.0',
    ghcr: { ...imageDigestsPrev },
  };
  let failApiWriteOnce = false;

  const server = createServer((req, res) => {
    if (req.url !== '/releases/stable') {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state.api));
      return;
    }
    if (req.method === 'PUT') {
      assert.equal(req.headers.authorization, 'Bearer test-gh-token');
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (failApiWriteOnce) {
          failApiWriteOnce = false;
          res.writeHead(502).end('bad gateway');
          return;
        }
        state.api = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state.api));
      });
      return;
    }
    res.writeHead(405).end();
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  try {
    const mockExec = (cmd, args) => {
      if (cmd === 'gh' && args[1] === 'download') {
        const dir = args[args.indexOf('--dir') + 1];
        if (args[2] === 'binaries-stable') {
          writeFileSync(join(dir, 'channel.json'), JSON.stringify(state.binaries));
          return '';
        }
        if (args[2] === 'v1.8.0-binaries') {
          writeFileSync(join(dir, 'release-index.json'), indexBytesNext);
          return '';
        }
      }
      if (cmd === 'gh' && args[1] === 'upload') {
        state.binaries = JSON.parse(readFileSync(args[3], 'utf8'));
        return '';
      }
      if (cmd === 'npm' && args[0] === 'view') {
        if (args[1].includes('@1.8.0')) return '1.8.0';
        return JSON.stringify({ latest: state.npm });
      }
      if (cmd === 'npm' && args[0] === 'dist-tag') {
        const ver = args[2].split('@').pop();
        state.npm = ver;
        return '';
      }
      if (cmd === 'skopeo' && args[0] === 'inspect') {
        return JSON.stringify({ config: { Labels: { 'org.opencontainers.image.version': state.binaries.version } } });
      }
      if (cmd === 'skopeo' && args[0] === 'copy') {
        const src = args[3].replace('docker://ghcr.io/kb-labs-team/', '');
        const [svc, digest] = src.split('@');
        state.ghcr[svc] = digest;
        return '';
      }
      throw new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    };

    const adapter = createProductionPointerAdapter({
      channel: 'stable',
      apiBaseUrl,
      env: { GITHUB_TOKEN: 'test-gh-token', NPM_TOKEN: 'test-npm-token' },
      exec: mockExec,
      resolveExistingDigest: async (ref) => {
        const short = ref.replace('ghcr.io/kb-labs-team/', '');
        const [svc, tag] = short.split(':');
        if (tag === 'latest') return state.ghcr[svc];
        if (tag === '1.8.0') return imageDigestsNext[svc];
        return null;
      },
    });

    const target = {
      version: '1.8.0',
      channel: 'stable',
      releaseTag: 'v1.8.0-binaries',
      indexDigest: digestNext,
      imageDigests: imageDigestsNext,
    };

    // Failure on real HTTP PUT 502 must trigger automatic rollback restoring ALL 4 pointers.
    failApiWriteOnce = true;
    const rolledBack = await promoteAtomically({ target, adapter });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(rolledBack.rollback.restorationComplete, true);
    assert.equal(state.npm, '1.7.0');
    assert.equal(state.api.version, '1.7.0');
    assert.equal(state.binaries.version, '1.7.0');
    assert.deepEqual(state.ghcr, imageDigestsPrev);

    // Retry happy path promotes all 4 pointers through the real HTTP server & adapter.
    const promoted = await promoteAtomically({ target, adapter });
    assert.equal(promoted.status, 'promoted');
    assert.equal(promoted.promoted, true);
    assert.equal(state.npm, '1.8.0');
    assert.equal(state.api.version, '1.8.0');
    assert.equal(state.binaries.version, '1.8.0');
    assert.deepEqual(state.ghcr, imageDigestsNext);
  } finally {
    server.close();
  }
});

// case: S-467.6
test('dry-run emits dry-run-simulated with promoted:false, live rollback rejects simulated snapshots, and workflows enforce least privilege', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-atomic-dry-'));
  try {
    const manifestPath = join(dir, 'platform-images.json');
    const simSnapPath = join(dir, 'pointer-snapshot.simulated.json');
    const reportPath = join(dir, 'promotion-report.json');
    const digests = makeDigests('4');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        version: '1.8.0',
        images: Object.fromEntries(IMAGE_NAMES.map((n) => [n, `ghcr.io/kb-labs-team/${n}@${digests[n]}`])),
      }),
    );

    execFileSync(process.execPath, [
      scriptPath,
      'promote',
      '--manifest', manifestPath,
      '--version', '1.8.0',
      '--index-digest', `sha256:${'b'.repeat(64)}`,
      '--snapshot-out', simSnapPath,
      '--report-out', reportPath,
      '--dry-run',
    ]);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.status, 'dry-run-simulated');
    assert.equal(report.promoted, false);
    assert.equal(report.mutated, false);
    assert.equal(report.simulated, true);

    const simSnap = JSON.parse(readFileSync(simSnapPath, 'utf8'));
    assert.equal(simSnap.simulated, true);

    // Live rollback MUST reject a simulated dry-run snapshot!
    const liveAttempt = spawnSync(
      process.execPath,
      [scriptPath, 'rollback', '--snapshot', simSnapPath, '--reason', 'should fail'],
      { encoding: 'utf8' },
    );
    assert.notEqual(liveAttempt.status, 0);
    assert.match(liveAttempt.stderr, /simulated dry-run snapshot/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /validate:/);
  assert.match(workflowRaw, /coordinate_dry_run:/);
  assert.match(workflowRaw, /coordinate_live:/);
  assert.match(workflowRaw, /release-pointer-dryrun-/);
  assert.doesNotMatch(workflowRaw, /pointers\.json/);
  assert.doesNotMatch(workflowRaw, /secrets\.(?!GITHUB_TOKEN\b|NPM_TOKEN\b)[A-Z0-9_]+/);
  assert.match(releaseTrainRaw, /ring0_gate:/);
  assert.match(releaseTrainRaw, /promote_pointers:/);
  assert.match(releaseTrainRaw, /needs\.ring0_gate\.result == 'success'/);
});
