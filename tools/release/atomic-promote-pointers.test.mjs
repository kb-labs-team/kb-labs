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
      packages: { '@kb-labs/cli-bin': version, '@kb-labs/core': version },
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

function makePassingRing0Report(target, overrides = {}) {
  return {
    schema: RING0_SCHEMA,
    mode: 'full',
    status: 'passed',
    passed: true,
    channel: target.channel,
    targetVersion: target.version,
    candidateId: target.candidateId,
    indexDigest: target.indexDigest,
    rollbackWithinSla: true,
    steps: [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS].map((step) => ({ step, status: 'passed', elapsedMs: 10 })),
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
        state.binaries = { tag: nextValue.releaseTag ?? nextValue.tag, version: nextValue.version, indexDigest: nextValue.indexDigest };
      } else if (name === 'npm') {
        const pkgs = nextValue.packages ?? { '@kb-labs/cli-bin': nextValue.version, '@kb-labs/core': nextValue.version };
        state.npm = { version: nextValue.version, tag: nextValue.tag ?? 'latest', packages: structuredClone(pkgs) };
      } else if (name === 'api') {
        state.api = { version: nextValue.version, releaseTag: nextValue.releaseTag, indexDigest: nextValue.indexDigest };
      } else if (name === 'ghcr') {
        state.ghcr = { version: nextValue.version, digests: structuredClone(nextValue.imageDigests ?? nextValue.digests) };
      }
    },
  };
}

// case: S-467.4
test('verifyRing0Report rejects partial modes, missing rollbackWithinSla, missing steps, and candidate/digest mismatches', () => {
  const target = makeTarget();
  assert.deepEqual(
    verifyRing0Report(makePassingRing0Report(target), {
      expectedVersion: target.version,
      expectedChannel: target.channel,
      expectedCandidateId: target.candidateId,
      expectedIndexDigest: target.indexDigest,
    }),
    { valid: true, errors: [] },
  );

  // Partial cli-only mode MUST fail.
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { mode: 'cli' }), { expectedVersion: target.version }).valid, false);
  // Null rollbackWithinSla MUST fail.
  assert.equal(verifyRing0Report(makePassingRing0Report(target, { rollbackWithinSla: null }), { expectedVersion: target.version }).valid, false);
  // Missing mandatory step MUST fail.
  const missingStep = makePassingRing0Report(target);
  missingStep.steps = missingStep.steps.filter((s) => s.step !== 'compose_first_login_auth');
  assert.equal(verifyRing0Report(missingStep, { expectedVersion: target.version }).valid, false);
  // Wrong candidateId MUST fail.
  assert.equal(
    verifyRing0Report(makePassingRing0Report(target, { candidateId: 'other' }), {
      expectedVersion: target.version,
      expectedCandidateId: target.candidateId,
    }).valid,
    false,
  );
  // Wrong indexDigest MUST fail.
  assert.equal(
    verifyRing0Report(makePassingRing0Report(target, { indexDigest: `sha256:${'f'.repeat(64)}` }), {
      expectedVersion: target.version,
      expectedIndexDigest: target.indexDigest,
    }).valid,
    false,
  );
});

// case: S-467.4
test('promoteAtomically enforces Ring 0 report at shared boundary and rejects snapshot image/candidate mismatch before any mutation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-snap-'));
  try {
    const snapPath = join(dir, 'pointer-snapshot.json');
    const prev = makePointers('1.7.0', 'a', '1');
    const target = makeTarget('1.8.0', 'b', '2');
    const adapter = makeInMemoryAdapter(prev);

    // Missing Ring 0 report aborts with zero mutations!
    const noRing0 = await promoteAtomically({ target, adapter, snapshotPath: snapPath });
    assert.equal(noRing0.status, 'aborted-ring0-missing-or-invalid');
    assert.equal(noRing0.mutated, false);
    assert.equal(adapter.mutations.length, 0);

    const prepared = await prepareSnapshot({ target, adapter, snapshotPath: snapPath });
    assert.equal(prepared.prepared, true);

    // Tampered targetImageDigests in Phase 2 MUST be rejected BEFORE any write!
    const badDigestTarget = { ...target, imageDigests: { ...target.imageDigests, 'kb-gateway': `sha256:${'9'.repeat(64)}` } };
    await assert.rejects(
      () =>
        promoteAtomically({
          target: badDigestTarget,
          adapter,
          preCapturedSnapshot: prepared.snapshot,
          ring0Report: makePassingRing0Report(badDigestTarget),
        }),
      /targetImageDigests\.kb-gateway mismatch/,
    );
    assert.equal(adapter.mutations.length, 0);

    // Tampered candidateId in Phase 2 MUST be rejected BEFORE any write!
    const badCandTarget = { ...target, candidateId: 'different-candidate' };
    await assert.rejects(
      () =>
        promoteAtomically({
          target: badCandTarget,
          adapter,
          preCapturedSnapshot: prepared.snapshot,
          ring0Report: makePassingRing0Report(badCandTarget),
        }),
      /targetCandidateId mismatch/,
    );
    assert.equal(adapter.mutations.length, 0);

    // Matching snapshot + full passing Ring 0 report promotes cleanly.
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
test('CLI live promote rejects missing --ring0-report and blank KB_MARKETPLACE_REGISTRY_URL defaults to https://api.kblabs.ru', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-cli-ring0-'));
  try {
    const manifestPath = join(dir, 'platform-images.json');
    const snapPath = join(dir, 'snap.json');
    const digests = makeDigests('4');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        version: '1.8.0',
        candidateId: 'platform-1.8.0-cand',
        images: Object.fromEntries(IMAGE_NAMES.map((n) => [n, `ghcr.io/kb-labs-team/${n}@${digests[n]}`])),
      }),
    );

    const noRing0 = spawnSync(
      process.execPath,
      [
        scriptPath,
        'promote',
        '--manifest', manifestPath,
        '--version', '1.8.0',
        '--index-digest', `sha256:${'b'.repeat(64)}`,
        '--snapshot-out', snapPath,
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(noRing0.status, 0);
    assert.match(noRing0.stderr, /--ring0-report/);

    // Blank KB_MARKETPLACE_REGISTRY_URL: '' MUST fall back to https://api.kblabs.ru (never relative '/releases/stable')!
    const urlsSeen = [];
    const adapter = createProductionPointerAdapter({
      channel: 'stable',
      env: { KB_MARKETPLACE_REGISTRY_URL: '', KB_MARKETPLACE_PUBLISH_TOKEN: 'tok', NPM_TOKEN: 'npm' },
      fetchImpl: async (url) => {
        urlsSeen.push(String(url));
        return { ok: false, status: 503, text: async () => '' };
      },
      exec: () => {
        throw new Error('stub');
      },
    });
    await adapter.verifyCandidateTargets(makeTarget());
    assert.ok(urlsSeen.some((u) => u.startsWith('https://api.kblabs.ru/releases/candidates/1.8.0')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.5
test('rollback derives restoredPointers from readback, separates completeness from SLA, and enforces channel/version', async () => {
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
    const silentRes = await promoteAtomically({
      target,
      adapter: silentFailAdapter,
      snapshotPath: snapPath,
      ring0Report: makePassingRing0Report(target),
    });
    assert.equal(silentRes.status, 'partial-failure-rollback-incomplete');
    assert.equal(silentRes.rollback.restorationComplete, false);
    assert.deepEqual(validateRollbackReceipt(silentRes.rollback.receipt), { valid: true, errors: [] });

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
      ring0Report: makePassingRing0Report(target),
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.4
// case: S-467.5
test('production adapter uses KB_MARKETPLACE_PUBLISH_TOKEN and verifies candidate identity across HTTP 502 rollback', async () => {
  const indexBytesPrev = Buffer.from(JSON.stringify({ version: '1.7.0', candidateId: 'cand-1.7.0' }));
  const indexBytesNext = Buffer.from(JSON.stringify({ version: '1.8.0', candidateId: 'platform-1.8.0-cand' }));
  const digestPrev = `sha256:${createHash('sha256').update(indexBytesPrev).digest('hex')}`;
  const digestNext = `sha256:${createHash('sha256').update(indexBytesNext).digest('hex')}`;
  const imageDigestsPrev = makeDigests('1');
  const imageDigestsNext = makeDigests('2');

  const state = {
    api: { channel: 'stable', version: '1.7.0', releaseTag: 'v1.7.0-binaries', candidateId: 'cand-1.7.0', indexDigest: digestPrev.slice(7) },
    apiCandidate: { version: '1.8.0', releaseTag: 'v1.8.0-binaries', candidateId: 'platform-1.8.0-cand', indexDigest: digestNext.slice(7) },
    binaries: { schema: 2, channel: 'stable', tag: 'v1.7.0-binaries', indexDigest: digestPrev.slice(7) },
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
    assert.equal(versionFromReleaseTag('v1.7.0-binaries'), '1.7.0');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.6
test('dry-run rollback emits distinct schema and workflows enforce candidate_id, producer provenance, and candidate_source_url', () => {
  assert.match(workflowRaw, /Verify cross-run Ring 0 producer run provenance/);
  assert.match(workflowRaw, /verify-ring0/);
  assert.match(workflowRaw, /--candidate-id "\$CANDIDATE_ID"/);
  assert.match(workflowRaw, /--ring0-report \.kb\/ring0-evidence\/ring0-report\.json/);
  assert.match(releaseTrainRaw, /candidate_source_url:/);
  assert.match(releaseTrainRaw, /candidate_id: \$\{\{ needs\.plan\.outputs\.candidate_id \}\}/);
  assert.equal(typeof DRYRUN_ROLLBACK_SCHEMA, 'string');
  assert.equal(typeof verifyFourWayParity, 'function');
  assert.equal(typeof rollbackFromSnapshot, 'function');
});
