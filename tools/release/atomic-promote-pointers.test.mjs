import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import { validateRollbackReceipt } from '../../scripts/release/release-train-manifest.mjs';
import {
  DRYRUN_ROLLBACK_SCHEMA,
  POINTER_NAMES,
  PROMOTION_RESULT_SCHEMA,
  SNAPSHOT_SCHEMA,
  createProductionPointerAdapter,
  prepareSnapshot,
  promoteAtomically,
  rollbackFromSnapshot,
  verifyFourWayParity,
  versionFromReleaseTag,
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

function makePointers(version, indexSeed, imageSeed, extraNpm = {}) {
  return {
    binaries: {
      tag: `v${version}-binaries`,
      version,
      indexDigest: `sha256:${indexSeed.repeat(64)}`,
    },
    npm: {
      version,
      tag: 'latest',
      packages: { '@kb-labs/cli-bin': version, '@kb-labs/core': version, ...extraNpm },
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
    candidateId: `platform-${version}-cand`,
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
        const pkgs = nextValue.packages ?? {
          '@kb-labs/cli-bin': nextValue.version,
          '@kb-labs/core': nextValue.version,
        };
        state.npm = { version: nextValue.version, tag: nextValue.tag ?? 'latest', packages: structuredClone(pkgs) };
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
test('versionFromReleaseTag strips terminal -binaries before SemVer parse', () => {
  assert.equal(versionFromReleaseTag('v1.7.0-binaries'), '1.7.0');
  assert.equal(versionFromReleaseTag('1.8.2-canary.4-binaries'), '1.8.2-canary.4');
  assert.equal(versionFromReleaseTag('v2.0.0'), '2.0.0');
  assert.equal(versionFromReleaseTag('not-a-version'), null);
});

// case: S-467.4
test('2-phase split prepareSnapshot -> promoteAtomically persists snapshot before mutation and checks ALL npm packages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-snap-'));
  try {
    const snapPath = join(dir, 'pointer-snapshot.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');
    const adapter = makeInMemoryAdapter(prev);

    const prepared = await prepareSnapshot({ target, adapter, snapshotPath: snapPath });
    assert.equal(prepared.prepared, true);
    assert.equal(prepared.mutated, false);
    assert.equal(adapter.mutations.length, 0);
    assert.equal(JSON.parse(readFileSync(snapPath, 'utf8')).simulated, false);

    // Phase 2 using pre-captured snapshot succeeds and advances binaries last.
    const promoted = await promoteAtomically({
      target,
      adapter,
      preCapturedSnapshot: prepared.snapshot,
      snapshotPath: snapPath,
    });
    assert.equal(promoted.schema, PROMOTION_RESULT_SCHEMA);
    assert.equal(promoted.status, 'promoted');
    assert.equal(promoted.promoted, true);
    assert.deepEqual(adapter.mutations.map((m) => m.name), ['npm', 'ghcr', 'api', 'binaries']);

    // Multi-package npm parity catches divergence in second package!
    const drifted = structuredClone(adapter.state);
    drifted.npm.packages['@kb-labs/core'] = '1.7.0';
    const parity = verifyFourWayParity(drifted, target);
    assert.equal(parity.ok, false);
    assert.ok(parity.mismatches.some((m) => m.includes('@kb-labs/core')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
test('Phase 1 aborts before mutation on missing snapshotPath, bad previous pointers, or snapshot write failure', async () => {
  const prev = makePointers('1.7.0', 'a', '1');
  const adapter = makeInMemoryAdapter(prev);

  const noPathRes = await promoteAtomically({ target: makeTarget(), adapter });
  assert.equal(noPathRes.status, 'aborted-snapshot-write');
  assert.equal(noPathRes.mutated, false);
  assert.equal(adapter.mutations.length, 0);

  const badPrev = makePointers('1.7.0', 'a', '1');
  badPrev.ghcr.digests['kb-gateway'] = 'not-a-digest';
  const badAdapter = makeInMemoryAdapter(badPrev);
  const badRes = await prepareSnapshot({ target: makeTarget(), adapter: badAdapter, snapshotPath: '/tmp/unused.json' });
  assert.equal(badRes.status, 'aborted-preflight');
  assert.equal(badAdapter.mutations.length, 0);

  const unwritableDir = mkdtempSync(join(tmpdir(), 'kb-snap-dir-'));
  try {
    const snapFailRes = await prepareSnapshot({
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
test('rollback derives restoredPointers from readback, separates completeness from SLA, and enforces channel/version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-rb-'));
  try {
    const snapPath = join(dir, 'snap.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');

    // Silent no-op write on `npm` during rollback must fail via live readback!
    const silentFailAdapter = makeInMemoryAdapter(prev, {
      onUpdate: async (name, nextValue) => {
        if (name === 'api' && nextValue.version === '1.8.0') throw new Error('api timeout');
        if (name === 'npm' && nextValue.version === '1.7.0') return 'skip-mutate';
      },
    });
    const silentRes = await promoteAtomically({ target, adapter: silentFailAdapter, snapshotPath: snapPath });
    assert.equal(silentRes.status, 'partial-failure-rollback-incomplete');
    assert.equal(silentRes.rollback.restorationComplete, false);
    assert.ok(silentRes.rollback.failedPointers.some((f) => f.pointer === 'npm'));
    assert.deepEqual(validateRollbackReceipt(silentRes.rollback.receipt), { valid: true, errors: [] });

    // Slow-but-complete rollback remains status: 'rolled-back' with slaMet: false!
    let clock = 0;
    const slowAdapter = makeInMemoryAdapter(prev, {
      onUpdate: async (name, nextValue) => {
        if (name === 'binaries' && nextValue.version === '1.8.0') throw new Error('binaries 502');
      },
    });
    const slowRes = await promoteAtomically({
      target,
      adapter: slowAdapter,
      snapshotPath: snapPath,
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

    // Channel/version mismatch rejected before any write!
    const savedSnap = JSON.parse(readFileSync(snapPath, 'utf8'));
    await assert.rejects(
      () => rollbackFromSnapshot({ snapshot: savedSnap, adapter: slowAdapter, expectedChannel: 'canary', expectedVersion: '1.8.0' }),
      /channel mismatch/i,
    );
    await assert.rejects(
      () => rollbackFromSnapshot({ snapshot: savedSnap, adapter: slowAdapter, expectedChannel: 'stable', expectedVersion: '9.9.9' }),
      /targetVersion mismatch/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
// case: S-467.5
test('production adapter uses KB_MARKETPLACE_PUBLISH_TOKEN (never GITHUB_TOKEN) and validates candidate identity on binaries & API', async () => {
  const indexBytesPrev = Buffer.from(JSON.stringify({ version: '1.7.0', candidateId: 'cand-1.7.0' }));
  const indexBytesNext = Buffer.from(JSON.stringify({ version: '1.8.0', candidateId: 'platform-1.8.0-cand' }));
  const digestPrev = `sha256:${createHash('sha256').update(indexBytesPrev).digest('hex')}`;
  const digestNext = `sha256:${createHash('sha256').update(indexBytesNext).digest('hex')}`;
  const imageDigestsPrev = makeDigests('1');
  const imageDigestsNext = makeDigests('2');

  const state = {
    api: {
      channel: 'stable',
      version: '1.7.0',
      releaseTag: 'v1.7.0-binaries',
      candidateId: 'cand-1.7.0',
      indexDigest: digestPrev.slice('sha256:'.length),
    },
    apiCandidate: {
      version: '1.8.0',
      releaseTag: 'v1.8.0-binaries',
      candidateId: 'platform-1.8.0-cand',
      indexDigest: digestNext.slice('sha256:'.length),
    },
    binaries: {
      schema: 2,
      channel: 'stable',
      tag: 'v1.7.0-binaries',
      indexDigest: digestPrev.slice('sha256:'.length),
    },
    npm: { '@kb-labs/cli-bin': '1.7.0', '@kb-labs/core': '1.7.0' },
    ghcr: { ...imageDigestsPrev },
  };
  let failApiWriteOnce = false;
  const authHeadersSeen = [];

  const server = createServer((req, res) => {
    if (req.url === '/releases/candidates/1.8.0' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state.apiCandidate));
      return;
    }
    if (req.url === '/releases/stable' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state.api));
      return;
    }
    if (req.url === '/releases/stable' && req.method === 'PUT') {
      authHeadersSeen.push(req.headers.authorization);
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
    res.writeHead(404).end();
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  const dir = mkdtempSync(join(tmpdir(), 'kb-prod-snap-'));

  try {
    const mockExec = (cmd, args) => {
      if (cmd === 'gh' && args[1] === 'download') {
        const outDir = args[args.indexOf('--dir') + 1];
        if (args[2] === 'binaries-stable') {
          writeFileSync(join(outDir, 'channel.json'), JSON.stringify(state.binaries));
          return '';
        }
        if (args[2] === 'v1.8.0-binaries') {
          writeFileSync(join(outDir, 'release-index.json'), indexBytesNext);
          return '';
        }
      }
      if (cmd === 'gh' && args[1] === 'upload') {
        state.binaries = JSON.parse(readFileSync(args[3], 'utf8'));
        return '';
      }
      if (cmd === 'npm' && args[0] === 'view') {
        if (args[1].endsWith('@1.8.0')) return '1.8.0';
        return JSON.stringify({ latest: state.npm[args[1]] });
      }
      if (cmd === 'npm' && args[0] === 'dist-tag') {
        const spec = args[2];
        const at = spec.lastIndexOf('@');
        state.npm[spec.slice(0, at)] = spec.slice(at + 1);
        return '';
      }
      if (cmd === 'skopeo' && args[0] === 'inspect') {
        return JSON.stringify({ config: { Labels: { 'org.opencontainers.image.version': state.api.version } } });
      }
      if (cmd === 'skopeo' && args[0] === 'copy') {
        const src = args[3].replace('docker://ghcr.io/kb-labs-team/', '');
        const [svc, digest] = src.split('@');
        state.ghcr[svc] = digest;
        return '';
      }
      throw new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    };

    // Missing KB_MARKETPLACE_PUBLISH_TOKEN must fail Phase 1 even if GITHUB_TOKEN is present!
    const noTokenAdapter = createProductionPointerAdapter({
      channel: 'stable',
      npmPackages: ['@kb-labs/cli-bin', '@kb-labs/core'],
      apiBaseUrl: `http://127.0.0.1:${port}`,
      env: { GITHUB_TOKEN: 'gh-secret-must-never-leak', NPM_TOKEN: 'test-npm' },
      exec: mockExec,
      resolveExistingDigest: async (ref) => {
        const [svc, tag] = ref.replace('ghcr.io/kb-labs-team/', '').split(':');
        return tag === 'latest' ? state.ghcr[svc] : imageDigestsNext[svc];
      },
    });
    const abortedNoToken = await prepareSnapshot({
      target: { ...makeTarget(), indexDigest: digestNext, imageDigests: imageDigestsNext },
      adapter: noTokenAdapter,
      snapshotPath: join(dir, 'should-not-write.json'),
    });
    assert.equal(abortedNoToken.prepared, false);
    assert.ok(abortedNoToken.errors.some((e) => e.includes('KB_MARKETPLACE_PUBLISH_TOKEN')));

    // With dedicated KB_MARKETPLACE_PUBLISH_TOKEN, Authorization MUST use it (never GITHUB_TOKEN).
    const adapter = createProductionPointerAdapter({
      channel: 'stable',
      npmPackages: ['@kb-labs/cli-bin', '@kb-labs/core'],
      apiBaseUrl: `http://127.0.0.1:${port}`,
      env: {
        GITHUB_TOKEN: 'gh-secret-must-never-leak',
        KB_MARKETPLACE_PUBLISH_TOKEN: 'mp-publish-token',
        NPM_TOKEN: 'test-npm',
      },
      exec: mockExec,
      resolveExistingDigest: async (ref) => {
        const [svc, tag] = ref.replace('ghcr.io/kb-labs-team/', '').split(':');
        return tag === 'latest' ? state.ghcr[svc] : imageDigestsNext[svc];
      },
    });

    const target = {
      version: '1.8.0',
      channel: 'stable',
      releaseTag: 'v1.8.0-binaries',
      candidateId: 'platform-1.8.0-cand',
      indexDigest: digestNext,
      imageDigests: imageDigestsNext,
    };

    // Wrong candidateId on API candidate endpoint aborts preflight!
    state.apiCandidate.candidateId = 'wrong-candidate';
    const badCand = await prepareSnapshot({ target, adapter, snapshotPath: join(dir, 'bad-cand.json') });
    assert.equal(badCand.prepared, false);
    assert.ok(badCand.errors.some((e) => e.includes('candidateId')));
    state.apiCandidate.candidateId = 'platform-1.8.0-cand';

    // Real HTTP 502 triggers full rollback across all 4 pointers including both npm packages!
    failApiWriteOnce = true;
    const rolledBack = await promoteAtomically({ target, adapter, snapshotPath: join(dir, 'snap.json') });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.deepEqual(state.npm, { '@kb-labs/cli-bin': '1.7.0', '@kb-labs/core': '1.7.0' });
    assert.deepEqual(state.ghcr, imageDigestsPrev);
    assert.equal(state.binaries.tag, 'v1.7.0-binaries');

    // Happy path succeeds and ONLY sends KB_MARKETPLACE_PUBLISH_TOKEN to API.
    const promoted = await promoteAtomically({ target, adapter, snapshotPath: join(dir, 'snap2.json') });
    assert.equal(promoted.status, 'promoted');
    assert.ok(authHeadersSeen.length >= 2);
    assert.ok(authHeadersSeen.every((h) => h === 'Bearer mp-publish-token'));
    assert.deepEqual(state.npm, { '@kb-labs/cli-bin': '1.8.0', '@kb-labs/core': '1.8.0' });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.6
test('dry-run rollback emits distinct simulation schema, live rollback rejects simulated snapshots, and workflows gate promotion properly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-atomic-dry-'));
  try {
    const manifestPath = join(dir, 'platform-images.json');
    const simSnapPath = join(dir, 'pointer-snapshot.simulated.json');
    const reportPath = join(dir, 'rollback-dryrun.json');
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
      '--dry-run',
    ]);

    execFileSync(process.execPath, [
      scriptPath,
      'rollback',
      '--snapshot', simSnapPath,
      '--channel', 'stable',
      '--version', '1.8.0',
      '--report-out', reportPath,
      '--dry-run',
    ]);
    const simReport = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(simReport.schema, DRYRUN_ROLLBACK_SCHEMA);
    assert.equal(simReport.status, 'dry-run-simulated');
    assert.equal(simReport.simulated, true);
    assert.equal(simReport.restored, false);
    assert.equal(simReport.ok, false);

    // Live rollback MUST reject simulated snapshot!
    const liveAttempt = spawnSync(
      process.execPath,
      [scriptPath, 'rollback', '--snapshot', simSnapPath, '--channel', 'stable', '--version', '1.8.0'],
      { encoding: 'utf8' },
    );
    assert.notEqual(liveAttempt.status, 0);
    assert.match(liveAttempt.stderr, /simulated dry-run snapshot/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /verify_ring0:/);
  assert.match(workflowRaw, /prepare_snapshot:/);
  assert.match(workflowRaw, /Upload durable recovery snapshot BEFORE Phase 2 mutation/);
  assert.match(workflowRaw, /KB_MARKETPLACE_PUBLISH_TOKEN/);
  assert.doesNotMatch(workflowRaw, /GITHUB_TOKEN.*api\.kblabs/i);
  assert.match(releaseTrainRaw, /Live stable release train requires exact SemVer previous_version/);
  assert.match(releaseTrainRaw, /ring0_report_artifact:/);
});
