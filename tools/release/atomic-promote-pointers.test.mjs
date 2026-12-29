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
import { COMPOSE_STEPS, REQUIRED_CLI_STEPS, RING0_SCHEMA } from './ring0-blackbox-gate.mjs';
import { validateRollbackReceipt } from '../../scripts/release/release-train-manifest.mjs';
import {
  DRYRUN_ROLLBACK_SCHEMA,
  POINTER_NAMES,
  PROMOTION_RESULT_SCHEMA,
  createProductionPointerAdapter,
  prepareSnapshot,
  promoteAtomically,
  rollbackFromSnapshot,
  verifyFourWayParity,
  verifyRing0Report,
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

function makeRealReleaseIndexBytes(version) {
  return Buffer.from(
    JSON.stringify({
      schema: 'kb.create.release-index/v2',
      digest: 'sha256:placeholder',
      channels: { stable: version },
      platforms: [{ id: 'platform', version }],
      sdks: [],
      plugins: [],
      adapters: [],
    }),
  );
}

function makePointers(version, indexSeed, imageSeed, candidateId = `cand-${version}`) {
  return {
    binaries: { tag: `v${version}-binaries`, version, candidateId, indexDigest: `sha256:${indexSeed.repeat(64)}` },
    npm: { version, tag: 'latest', packages: { '@kb-labs/cli-bin': version, '@kb-labs/core': version } },
    api: { version, releaseTag: `v${version}-binaries`, candidateId, indexDigest: `sha256:${indexSeed.repeat(64)}` },
    ghcr: { version, digests: makeDigests(imageSeed) },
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

function makePassingRing0Report(target, overrides = {}) {
  const prevVersion = '1.7.0';
  const rollbackElapsedMs = overrides.rollbackElapsedMs ?? 2400;
  const steps = [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS].map((step) => {
    const base = { step, status: 'passed', elapsedMs: step === 'offline_rollback' ? rollbackElapsedMs : 10 };
    if (step === 'verify_previous_version' || step === 'verify_rolled_back_version') base.observedVersion = prevVersion;
    if (step === 'verify_target_version' || step === 'verify_updated_again_version') {
      base.observedVersion = target.version;
      base.indexDigest = target.indexDigest;
    }
    if (step === 'verify_auth_status' || step === 'compose_first_login_auth') base.authenticated = true;
    if (step === 'offline_rollback_probe') base.offlineVerified = true;
    return base;
  });
  return {
    schema: RING0_SCHEMA,
    mode: 'full',
    status: 'passed',
    passed: true,
    channel: target.channel,
    previousVersion: prevVersion,
    targetVersion: target.version,
    candidateId: target.candidateId,
    indexDigest: target.indexDigest,
    composeImageDigests: structuredClone(target.imageDigests),
    rollbackElapsedMs,
    rollbackWithinSla: true,
    steps,
    ...overrides,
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
    async verifyCandidateTargets() {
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
          ...(nextValue.candidateId ? { candidateId: nextValue.candidateId } : {}),
        };
      } else if (name === 'npm') {
        const pkgs = nextValue.packages ?? { '@kb-labs/cli-bin': nextValue.version, '@kb-labs/core': nextValue.version };
        state.npm = { version: nextValue.version, tag: nextValue.tag ?? 'latest', packages: structuredClone(pkgs) };
      } else if (name === 'api') {
        state.api = {
          version: nextValue.version,
          releaseTag: nextValue.releaseTag,
          indexDigest: nextValue.indexDigest,
          ...(nextValue.candidateId ? { candidateId: nextValue.candidateId } : {}),
        };
      } else if (name === 'ghcr') {
        state.ghcr = { version: nextValue.version, digests: structuredClone(nextValue.imageDigests ?? nextValue.digests) };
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
test('verifyRing0Report enforces distinct previousVersion, matching rollbackElapsedMs, per-step indexDigest, ordering, auth, and offline flags', () => {
  const target = makeTarget();
  const expect = {
    expectedVersion: target.version,
    expectedChannel: target.channel,
    expectedCandidateId: target.candidateId,
    expectedIndexDigest: target.indexDigest,
    expectedImageDigests: target.imageDigests,
  };
  assert.deepEqual(verifyRing0Report(makePassingRing0Report(target), expect), { valid: true, errors: [] });

  // Missing previousVersion MUST fail!
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { previousVersion: undefined }), expect).valid, false);
  // Identical previousVersion and targetVersion (including leading 'v'!) MUST fail!
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { previousVersion: target.version }), expect).valid, false);
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { previousVersion: `v${target.version}` }), expect).valid, false);
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { previousVersion: 'not-semver' }), expect).valid, false);
  // Equal SemVer precedence (+build metadata) and invalid numeric prerelease leading zero MUST fail even when observations match!
  for (const previousVersion of [`${target.version}+build.1`, `${target.version}-rc.01`]) {
    const r = makePassingRing0Report(target, { previousVersion });
    for (const s of r.steps) {
      if (s.observedVersion === '1.7.0') s.observedVersion = previousVersion;
    }
    assert.equal(verifyRing0Report(r, expect).valid, false, `expected ${previousVersion} to be rejected`);
  }
  // Contradictory offline_rollback.elapsedMs vs report.rollbackElapsedMs MUST fail!
  const contradictoryTiming = makePassingRing0Report(target);
  contradictoryTiming.steps.find((s) => s.step === 'offline_rollback').elapsedMs = 123;
  assert.equal(verifyRing0Report(contradictoryTiming, expect).valid, false);
  // Mismatched per-step indexDigest on update_again MUST fail!
  const badStepDigest = makePassingRing0Report(target);
  badStepDigest.steps.find((s) => s.step === 'verify_updated_again_version').indexDigest = `sha256:${'f'.repeat(64)}`;
  assert.equal(verifyRing0Report(badStepDigest, expect).valid, false);
  // Partial mode, duplicate, reorder, missing auth/offline, bad composeImageDigests:
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { mode: 'cli' }), expect).valid, false);
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { rollbackElapsedMs: 10_000 }), expect).valid, false);
  const dup = makePassingRing0Report(target);
  dup.steps.push(dup.steps[0]);
  assert.equal(verifyRing0Report(dup, expect).valid, false);
  const swapped = makePassingRing0Report(target);
  [swapped.steps[0], swapped.steps[1]] = [swapped.steps[1], swapped.steps[0]];
  assert.equal(verifyRing0Report(swapped, expect).valid, false);
  const noAuth = makePassingRing0Report(target);
  noAuth.steps.find((s) => s.step === 'verify_auth_status').authenticated = false;
  assert.equal(verifyRing0Report(noAuth, expect).valid, false);
  const noOffline = makePassingRing0Report(target);
  noOffline.steps.find((s) => s.step === 'offline_rollback_probe').offlineVerified = false;
  assert.equal(verifyRing0Report(noOffline, expect).valid, false);
  const badCompose = makePassingRing0Report(target);
  badCompose.composeImageDigests['kb-gateway'] = `sha256:${'f'.repeat(64)}`;
  assert.equal(verifyRing0Report(badCompose, expect).valid, false);
});

// case: S-467.4
test('promoteAtomically has no requireRing0 bypass, rejects snapshot mismatches, and checks missing/mismatched candidateId in parity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-snap-'));
  try {
    const snapPath = join(dir, 'pointer-snapshot.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');
    const adapter = makeInMemoryAdapter(prev);

    const noRing0 = await promoteAtomically({ target, adapter, snapshotPath: snapPath, requireRing0: false });
    assert.equal(noRing0.status, 'aborted-ring0-missing-or-invalid');
    assert.equal(adapter.mutations.length, 0);

    const prepared = await prepareSnapshot({ target, adapter, snapshotPath: snapPath });
    assert.equal(prepared.prepared, true);

    const badDigestTarget = { ...target, imageDigests: { ...target.imageDigests, 'kb-gateway': `sha256:${'9'.repeat(64)}` } };
    await assert.rejects(
      () => promoteAtomically({ target: badDigestTarget, adapter, preCapturedSnapshot: prepared.snapshot, ring0Report: makePassingRing0Report(badDigestTarget) }),
      /targetImageDigests\.kb-gateway mismatch/,
    );
    const badCandTarget = { ...target, candidateId: 'other-cand' };
    await assert.rejects(
      () => promoteAtomically({ target: badCandTarget, adapter, preCapturedSnapshot: prepared.snapshot, ring0Report: makePassingRing0Report(badCandTarget) }),
      /targetCandidateId mismatch/,
    );
    assert.equal(adapter.mutations.length, 0);

    const promoted = await promoteAtomically({
      target,
      adapter,
      preCapturedSnapshot: prepared.snapshot,
      ring0Report: makePassingRing0Report(target),
      snapshotPath: snapPath,
    });
    assert.equal(promoted.schema, PROMOTION_RESULT_SCHEMA);
    assert.equal(promoted.status, 'promoted');
    assert.deepEqual(adapter.mutations.map((m) => m.name), ['npm', 'ghcr', 'api', 'binaries']);

    const missingBinCand = structuredClone(adapter.state);
    delete missingBinCand.binaries.candidateId;
    assert.equal(verifyFourWayParity(missingBinCand, target).ok, false);
    const missingApiCand = structuredClone(adapter.state);
    delete missingApiCand.api.candidateId;
    assert.equal(verifyFourWayParity(missingApiCand, target).ok, false);
    const driftedNpm = structuredClone(adapter.state);
    driftedNpm.npm.packages['@kb-labs/core'] = '1.7.0';
    assert.equal(verifyFourWayParity(driftedNpm, target).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
// case: S-467.5
test('production adapter accepts real v2 release-index.json without candidateId, enforces candidateId on API, and rolls back on HTTP 502', async () => {
  const indexBytesPrev = makeRealReleaseIndexBytes('1.7.0');
  const indexBytesNext = makeRealReleaseIndexBytes('1.8.0');
  const digestPrev = `sha256:${createHash('sha256').update(indexBytesPrev).digest('hex')}`;
  const digestNext = `sha256:${createHash('sha256').update(indexBytesNext).digest('hex')}`;
  const imageDigestsPrev = makeDigests('1');
  const imageDigestsNext = makeDigests('2');

  const state = {
    api: { channel: 'stable', version: '1.7.0', releaseTag: 'v1.7.0-binaries', candidateId: 'cand-1.7.0', indexDigest: digestPrev.slice(7) },
    apiCandidate: { version: '1.8.0', releaseTag: 'v1.8.0-binaries', candidateId: 'platform-1.8.0-cand', indexDigest: digestNext.slice(7) },
    binaries: { schema: 2, channel: 'stable', tag: 'v1.7.0-binaries', candidateId: 'cand-1.7.0', indexDigest: digestPrev.slice(7) },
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
        const at = args[2].lastIndexOf('@');
        state.npm[args[2].slice(0, at)] = args[2].slice(at + 1);
        return '';
      }
      if (cmd === 'skopeo' && args[0] === 'inspect') {
        return JSON.stringify({ config: { Labels: { 'org.opencontainers.image.version': state.api.version } } });
      }
      if (cmd === 'skopeo' && args[0] === 'copy') {
        const [svc, digest] = args[3].replace('docker://ghcr.io/kb-labs-team/', '').split('@');
        state.ghcr[svc] = digest;
        return '';
      }
      throw new Error(`Unexpected exec: ${cmd} ${args.join(' ')}`);
    };

    const adapter = createProductionPointerAdapter({
      channel: 'stable',
      npmPackages: ['@kb-labs/cli-bin', '@kb-labs/core'],
      apiBaseUrl: `http://127.0.0.1:${port}`,
      env: { GITHUB_TOKEN: 'gh-never-forwarded', KB_MARKETPLACE_PUBLISH_TOKEN: 'mp-token', NPM_TOKEN: 'npm-token' },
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

    // Missing candidateId on API candidate record MUST fail preflight!
    delete state.apiCandidate.candidateId;
    const missingApiCand = await prepareSnapshot({ target, adapter, snapshotPath: join(dir, 'no-cand.json') });
    assert.equal(missingApiCand.prepared, false);
    assert.ok(missingApiCand.errors.some((e) => e.includes('candidateId')));
    state.apiCandidate.candidateId = 'platform-1.8.0-cand';

    // Real release-index.json (NO candidateId field) MUST pass preflight and rollback cleanly on HTTP 502!
    failApiWriteOnce = true;
    const rolledBack = await promoteAtomically({
      target,
      adapter,
      snapshotPath: join(dir, 'snap.json'),
      ring0Report: makePassingRing0Report(target),
    });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.deepEqual(state.npm, { '@kb-labs/cli-bin': '1.7.0', '@kb-labs/core': '1.7.0' });

    const promoted = await promoteAtomically({
      target,
      adapter,
      snapshotPath: join(dir, 'snap2.json'),
      ring0Report: makePassingRing0Report(target),
    });
    assert.equal(promoted.status, 'promoted');
    assert.ok(authHeadersSeen.every((h) => h === 'Bearer mp-token'));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.5
// case: S-467.6
test('rollback readback, SLA separation, channel/version check, dry-run distinct schema, and CLI enforcement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-rb-'));
  try {
    const snapPath = join(dir, 'snap.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');

    const silentFailAdapter = makeInMemoryAdapter(prev, {
      onUpdate: async (name, nextValue) => {
        if (name === 'api' && nextValue.version === '1.8.0') throw new Error('api timeout');
        if (name === 'npm' && nextValue.version === '1.7.0') return 'skip-mutate';
      },
    });
    const silentRes = await promoteAtomically({ target, adapter: silentFailAdapter, snapshotPath: snapPath, ring0Report: makePassingRing0Report(target) });
    assert.equal(silentRes.status, 'partial-failure-rollback-incomplete');
    assert.equal(silentRes.rollback.restorationComplete, false);
    assert.deepEqual(validateRollbackReceipt(silentRes.rollback.receipt), { valid: true, errors: [] });

    const savedSnap = JSON.parse(readFileSync(snapPath, 'utf8'));
    await assert.rejects(
      () => rollbackFromSnapshot({ snapshot: savedSnap, adapter: silentFailAdapter, expectedChannel: 'canary', expectedVersion: '1.8.0' }),
      /channel mismatch/i,
    );
    await assert.rejects(
      () => rollbackFromSnapshot({ snapshot: savedSnap, adapter: silentFailAdapter, expectedChannel: 'stable', expectedVersion: '9.9.9' }),
      /targetVersion mismatch/i,
    );

    const manifestPath = join(dir, 'platform-images.json');
    const simSnapPath = join(dir, 'pointer-snapshot.simulated.json');
    const reportPath = join(dir, 'rollback-dryrun.json');
    const digests = makeDigests('4');
    writeFileSync(
      manifestPath,
      JSON.stringify({ schemaVersion: 1, version: '1.8.0', candidateId: 'platform-1.8.0-cand', images: Object.fromEntries(IMAGE_NAMES.map((n) => [n, `ghcr.io/kb-labs-team/${n}@${digests[n]}`])) }),
    );
    const noRing0 = spawnSync(process.execPath, [scriptPath, 'promote', '--manifest', manifestPath, '--version', '1.8.0', '--index-digest', `sha256:${'b'.repeat(64)}`, '--snapshot-out', join(dir, 's.json')], { encoding: 'utf8' });
    assert.notEqual(noRing0.status, 0);
    assert.match(noRing0.stderr, /--ring0-report/);

    execFileSync(process.execPath, [scriptPath, 'promote', '--manifest', manifestPath, '--version', '1.8.0', '--index-digest', `sha256:${'b'.repeat(64)}`, '--snapshot-out', simSnapPath, '--dry-run']);
    execFileSync(process.execPath, [scriptPath, 'rollback', '--snapshot', simSnapPath, '--channel', 'stable', '--version', '1.8.0', '--report-out', reportPath, '--dry-run']);
    const simReport = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(simReport.schema, DRYRUN_ROLLBACK_SCHEMA);
    assert.equal(simReport.status, 'dry-run-simulated');
    assert.equal(simReport.simulated, true);
    assert.equal(simReport.restored, false);

    const liveSim = spawnSync(process.execPath, [scriptPath, 'rollback', '--snapshot', simSnapPath, '--channel', 'stable', '--version', '1.8.0'], { encoding: 'utf8' });
    assert.notEqual(liveSim.status, 0);
    assert.match(liveSim.stderr, /simulated dry-run snapshot/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(workflowRaw, /Verify cross-run Ring 0 producer run provenance/);
  assert.match(releaseTrainRaw, /candidate_source_url:/);
});
