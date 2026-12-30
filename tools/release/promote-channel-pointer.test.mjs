import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertMonotonicPromotion,
  buildForwardRollbackPointer,
  buildLauncherBootstrapV3,
  buildSignedV3PointerArtifacts,
  compareSemver,
  pushPointerBranchCas,
  readPointerBranchHead,
  readPointerFilesAtCommit,
  reconcileLegacyChannelMirror,
  verifyChannelV3Envelope,
  verifyLauncherBootstrapSignature,
} from './promote-channel-pointer.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function makeBinaryEntry({ version = '2.123.0', shaHex = 'f'.repeat(64), sizeBytes = 4096, os = 'linux', arch = 'amd64' } = {}) {
  return {
    id: 'kb-create',
    version,
    launcherVersion: version,
    os,
    arch,
    filename: `kb-create-${os}-${arch}`,
    sha256: shaHex,
    sizeBytes,
    url: `https://github.com/kb-labs-team/kb-labs/releases/download/v${version}-binaries/kb-create-${os}-${arch}`,
  };
}

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encodedPrivateKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const rawPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { encodedPrivateKey, rawPublicKey };
}

function initBareAndClone(root) {
  const bareDir = join(root, 'origin.git');
  const workA = join(root, 'work-a');
  const workB = join(root, 'work-b');
  const run = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  run(root, ['init', '--bare', bareDir]);
  run(root, ['clone', bareDir, workA]);
  run(root, ['clone', bareDir, workB]);
  return { bareDir, workA, workB };
}

test('S-469.4 buildLauncherBootstrapV3 rejects empty or incomplete binary metadata', () => {
  const kp = makeKeyPair();
  const base = {
    channel: 'stable',
    tag: 'v2.123.0-binaries',
    candidateId: 'cand-123',
    platformVersion: '2.123.0',
    launcherVersion: '2.123.0',
    sequence: 1,
    releaseIndexSha256: 'a'.repeat(64),
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  };

  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [] }),
    /non-empty array/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [{ filename: 'kb-create-linux-amd64', sha256: 'f'.repeat(64) }] }),
    /\.os must be a non-empty string/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [{ ...makeBinaryEntry(), arch: '' }] }),
    /\.arch must be a non-empty string/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [{ ...makeBinaryEntry(), launcherVersion: '9.9.9', version: '9.9.9' }] }),
    /does not match launcherVersion/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [{ ...makeBinaryEntry(), sizeBytes: 0 }] }),
    /sizeBytes must be a positive integer/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [{ ...makeBinaryEntry(), sha256: 'not-hex' }] }),
    /sha256 must be 64 lowercase hex/,
  );
  assert.throws(
    () => buildLauncherBootstrapV3({ ...base, binaries: [makeBinaryEntry(), makeBinaryEntry()] }),
    /duplicate binary target/,
  );
});

test('S-469.4 buildSignedV3PointerArtifacts signs launcher-bootstrap.json and channel.v3.json with exact WP 4 schema', () => {
  const kp = makeKeyPair();
  const indexSha = sha(Buffer.from('release-index-v2'));
  const artifacts = buildSignedV3PointerArtifacts({
    channel: 'stable',
    tag: 'v2.123.0-binaries',
    candidateId: 'cand-123',
    platformVersion: '2.123.0',
    launcherVersion: '2.123.0',
    sequence: 1,
    releaseIndexSha256: indexSha,
    binaries: [makeBinaryEntry({ version: '2.123.0', shaHex: 'f'.repeat(64), sizeBytes: 8192 })],
    previousPointerCommit: '',
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });

  // Exact WP 4 channel.v3.json schema check.
  assert.deepEqual(Object.keys(artifacts.channelV3).sort(), ['payload', 'signature']);
  assert.deepEqual(Object.keys(artifacts.channelV3.payload).sort(), [
    'candidateId',
    'channel',
    'launcherBootstrapSha256',
    'launcherVersion',
    'platformVersion',
    'previousPointerCommit',
    'releaseIndexSha256',
    'schema',
    'sequence',
    'tag',
  ]);
  assert.equal(artifacts.channelV3.payload.schema, 3);
  assert.equal(artifacts.channelV3.payload.launcherBootstrapSha256, sha(artifacts.launcherBootstrapBytes));

  // Verify Ed25519 signatures for both artifacts.
  const verifiedPayload = verifyChannelV3Envelope(artifacts.channelV3, kp.rawPublicKey);
  assert.equal(verifiedPayload.sequence, 1);
  assert.equal(artifacts.bootstrap.schema, 'kb.create.launcher-bootstrap/v3');
  // Verify raw serialized channel.v3.json embeds exact canonical payload bytes matching Go json.RawMessage.
  const rawEnvelopeText = artifacts.channelV3Bytes.toString('utf8');
  const rawPayloadSlice = rawEnvelopeText.slice(
    rawEnvelopeText.indexOf('"payload":') + '"payload":'.length,
    rawEnvelopeText.indexOf(',"signature":'),
  );
  assert.deepEqual(
    verifyChannelV3Envelope({ payload: JSON.parse(rawPayloadSlice), signature: artifacts.channelV3.signature }, kp.rawPublicKey),
    verifiedPayload,
  );
  assert.equal(rawPayloadSlice.includes('\n'), false, 'channel.v3.json raw payload must stay compact canonical JSON for Go json.RawMessage verification');
  assert.equal(
    verifyLauncherBootstrapSignature(artifacts.launcherBootstrapBytes, artifacts.launcherBootstrapSig, kp.rawPublicKey),
    true,
  );

  // Tampering with channel.v3.json payload or bootstrap fails closed.
  assert.throws(
    () => verifyChannelV3Envelope(
      { ...artifacts.channelV3, payload: { ...artifacts.channelV3.payload, sequence: 99 } },
      kp.rawPublicKey,
    ),
    /invalid channel\.v3\.json Ed25519 signature/,
  );
  assert.throws(
    () => verifyLauncherBootstrapSignature(Buffer.from('tampered'), artifacts.launcherBootstrapSig, kp.rawPublicKey),
    /invalid launcher-bootstrap\.json\.sig Ed25519 signature/,
  );
});

test('S-469.4 compareSemver and assertMonotonicPromotion reject stale sequences and SemVer downgrades', () => {
  assert.equal(compareSemver('2.123.0', '2.122.9'), 1);
  assert.equal(compareSemver('2.123.0-canary.10', '2.123.0-canary.2'), 1);
  assert.equal(compareSemver('2.123.0', '2.123.0-canary.99'), 1);
  assert.equal(compareSemver('2.123.0', '2.123.0'), 0);

  const prev = {
    schema: 3,
    channel: 'stable',
    tag: 'v2.123.0-binaries',
    candidateId: 'cand-1',
    platformVersion: '2.123.0',
    launcherVersion: '2.123.0',
    sequence: 5,
    releaseIndexSha256: '1'.repeat(64),
    launcherBootstrapSha256: '2'.repeat(64),
    previousPointerCommit: 'a'.repeat(40),
  };

  // Replayed sequence fails closed.
  assert.throws(
    () => assertMonotonicPromotion({
      previousPayload: prev,
      nextPayload: { ...prev, sequence: 5, platformVersion: '2.124.0' },
    }),
    /stale or replayed promotion sequence/,
  );
  // Lower sequence fails closed.
  assert.throws(
    () => assertMonotonicPromotion({
      previousPayload: prev,
      nextPayload: { ...prev, sequence: 4, platformVersion: '2.124.0' },
    }),
    /stale or replayed promotion sequence/,
  );
  // Same or downgraded SemVer fails closed on normal promotion.
  assert.throws(
    () => assertMonotonicPromotion({
      previousPayload: prev,
      nextPayload: { ...prev, sequence: 6, platformVersion: '2.123.0' },
    }),
    /stale or downgraded promotion version/,
  );
  assert.throws(
    () => assertMonotonicPromotion({
      previousPayload: prev,
      nextPayload: { ...prev, sequence: 6, platformVersion: '2.122.0' },
    }),
    /stale or downgraded promotion version/,
  );
  // Strict increment + higher SemVer succeeds.
  assert.equal(
    assertMonotonicPromotion({
      previousPayload: prev,
      nextPayload: { ...prev, sequence: 6, platformVersion: '2.124.0' },
    }).sequence,
    6,
  );
});

test('S-469.3, S-469.4, S-469.5, S-469.6 real bare git repo enforces atomic CAS, legacy mirror readback, and forward-only rollback', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-pointer-cas-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { workA, workB } = initBareAndClone(root);
  const kp = makeKeyPair();

  // 1) Genesis promotion v2.123.0 (seq 1)
  const v1 = buildSignedV3PointerArtifacts({
    channel: 'stable',
    tag: 'v2.123.0-binaries',
    candidateId: 'cand-123',
    platformVersion: '2.123.0',
    launcherVersion: '2.123.0',
    sequence: 1,
    releaseIndexSha256: sha(Buffer.from('index-2.123.0')),
    binaries: [makeBinaryEntry({ version: '2.123.0', shaHex: '1'.repeat(64), sizeBytes: 1024 })],
    previousPointerCommit: '',
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  const push1 = pushPointerBranchCas({
    repoDir: workA,
    channel: 'stable',
    expectedParentSha: '',
    commitMessage: 'promote v2.123.0 (seq 1)',
    files: {
      'channel.v3.json': v1.channelV3Bytes,
      'launcher-bootstrap.json': v1.launcherBootstrapBytes,
      'launcher-bootstrap.json.sig': v1.launcherBootstrapSig,
    },
  });
  assert.equal(readPointerBranchHead({ repoDir: workB, channel: 'stable' }), push1.commitSha);

  // 2) Concurrent writers both see push1.commitSha as expected parent.
  const v2Winner = buildSignedV3PointerArtifacts({
    channel: 'stable',
    tag: 'v2.124.0-binaries',
    candidateId: 'cand-124',
    platformVersion: '2.124.0',
    launcherVersion: '2.124.0',
    sequence: 2,
    releaseIndexSha256: sha(Buffer.from('index-2.124.0')),
    binaries: [makeBinaryEntry({ version: '2.124.0', shaHex: '2'.repeat(64), sizeBytes: 2048 })],
    previousPointerCommit: push1.commitSha,
    previousPayload: v1.channelV3.payload,
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  const push2 = pushPointerBranchCas({
    repoDir: workA,
    channel: 'stable',
    expectedParentSha: push1.commitSha,
    commitMessage: 'promote v2.124.0 (seq 2)',
    files: {
      'channel.v3.json': v2Winner.channelV3Bytes,
      'launcher-bootstrap.json': v2Winner.launcherBootstrapBytes,
      'launcher-bootstrap.json.sig': v2Winner.launcherBootstrapSig,
    },
  });
  assert.notEqual(push2.commitSha, push1.commitSha);

  // Competing writer with stale expectedParentSha (push1.commitSha) MUST FAIL CLOSED.
  const v2Loser = buildSignedV3PointerArtifacts({
    channel: 'stable',
    tag: 'v2.125.0-binaries',
    candidateId: 'cand-125',
    platformVersion: '2.125.0',
    launcherVersion: '2.125.0',
    sequence: 2,
    releaseIndexSha256: sha(Buffer.from('index-2.125.0')),
    binaries: [makeBinaryEntry({ version: '2.125.0', shaHex: '3'.repeat(64), sizeBytes: 3072 })],
    previousPointerCommit: push1.commitSha,
    previousPayload: v1.channelV3.payload,
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  assert.throws(
    () => pushPointerBranchCas({
      repoDir: workB,
      channel: 'stable',
      expectedParentSha: push1.commitSha,
      commitMessage: 'stale competing promote v2.125.0 (seq 2)',
      files: {
        'channel.v3.json': v2Loser.channelV3Bytes,
        'launcher-bootstrap.json': v2Loser.launcherBootstrapBytes,
        'launcher-bootstrap.json.sig': v2Loser.launcherBootstrapSig,
      },
    }),
    /git push --force-with-lease=refs\/heads\/release-pointers\/stable:/,
  );
  // Remote HEAD must still be push2.commitSha.
  assert.equal(readPointerBranchHead({ repoDir: workB, channel: 'stable' }), push2.commitSha);

  // 3) Serialized legacy mirror reconciler reads strictly from HEAD of release-pointers/stable.
  const mirrorAfterPromote = reconcileLegacyChannelMirror({
    repoDir: workB,
    channel: 'stable',
    expectedPublicKey: kp.rawPublicKey,
    previousHistory: ['v2.123.0-binaries'],
  });
  assert.equal(mirrorAfterPromote.tag, 'v2.124.0-binaries');
  assert.equal(mirrorAfterPromote.sequence, 2);
  assert.equal(mirrorAfterPromote.authoritative, false);
  assert.equal(mirrorAfterPromote.compatMirror, true);
  assert.equal(mirrorAfterPromote.sourceRef, 'refs/heads/release-pointers/stable');
  assert.equal(mirrorAfterPromote.sourceCommit, push2.commitSha);
  assert.deepEqual(mirrorAfterPromote.history, ['v2.124.0-binaries', 'v2.123.0-binaries']);

  // 4) Forward-only rollback after failed post-promotion smoke on push2 (seq 2) -> back to v2.123.0 as seq 3!
  const failedState = readPointerFilesAtCommit({ repoDir: workB, channel: 'stable' });
  assert.equal(failedState.headSha, push2.commitSha);
  const rollback = buildForwardRollbackPointer({
    channel: 'stable',
    failedHeadSha: failedState.headSha,
    failedPointer: failedState.channelV3,
    targetTag: 'v2.123.0-binaries',
    targetCandidateId: 'cand-123',
    targetPlatformVersion: '2.123.0',
    targetLauncherVersion: '2.123.0',
    targetReleaseIndexSha256: sha(Buffer.from('index-2.123.0')),
    targetBinaries: [makeBinaryEntry({ version: '2.123.0', shaHex: '1'.repeat(64), sizeBytes: 1024 })],
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  assert.equal(rollback.channelV3.payload.sequence, 3);
  assert.equal(rollback.channelV3.payload.previousPointerCommit, push2.commitSha);
  assert.equal(rollback.channelV3.payload.platformVersion, '2.123.0');
  assert.equal(rollback.channelV3.payload.launcherBootstrapSha256, sha(rollback.launcherBootstrapBytes));

  const push3 = pushPointerBranchCas({
    repoDir: workB,
    channel: 'stable',
    expectedParentSha: push2.commitSha,
    commitMessage: 'forward rollback to v2.123.0 (seq 3)',
    files: {
      'channel.v3.json': rollback.channelV3Bytes,
      'launcher-bootstrap.json': rollback.launcherBootstrapBytes,
      'launcher-bootstrap.json.sig': rollback.launcherBootstrapSig,
    },
  });

  // Verify history is strictly forward-only: push3 is a direct child of push2 (never reset!).
  const parentRes = spawnSync('git', ['rev-parse', `${push3.commitSha}^`], { cwd: workB, encoding: 'utf8' });
  assert.equal(parentRes.stdout.trim(), push2.commitSha);

  // Legacy mirror reconciler reflects rollback HEAD (seq 3, v2.123.0).
  const mirrorAfterRollback = reconcileLegacyChannelMirror({
    repoDir: workA,
    channel: 'stable',
    expectedPublicKey: kp.rawPublicKey,
    previousHistory: mirrorAfterPromote.history,
  });
  assert.equal(mirrorAfterRollback.tag, 'v2.123.0-binaries');
  assert.equal(mirrorAfterRollback.sequence, 3);
  assert.equal(mirrorAfterRollback.sourceCommit, push3.commitSha);
  assert.equal(mirrorAfterRollback.authoritative, false);
  assert.equal(mirrorAfterRollback.compatMirror, true);
});

test('S-469.4, S-469.6 CLI promote and rollback subcommands operate atomically against a bare git repo', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-pointer-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { workA } = initBareAndClone(root);
  const kp = makeKeyPair();
  const scriptPath = fileURLToPath(new URL('./promote-channel-pointer.mjs', import.meta.url));
  const env = {
    ...process.env,
    RELEASE_INDEX_SIGNING_KEY: kp.encodedPrivateKey,
    KB_CREATE_RELEASE_INDEX_PUBLIC_KEY: kp.rawPublicKey,
  };

  // Promote v2.200.0-canary.1 (seq 1) via CLI
  const staged1 = join(root, 'staged-1');
  const p1 = spawnSync(
    process.execPath,
    [
      scriptPath, 'promote',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.200.0-canary.1-binaries',
      '--candidate-id', 'cand-200',
      '--platform-version', '2.200.0-canary.1',
      '--launcher-version', '2.200.0-canary.1',
      '--release-index-sha256', 'a'.repeat(64),
      '--binaries-json', JSON.stringify([makeBinaryEntry({ version: '2.200.0-canary.1', shaHex: 'b'.repeat(64), sizeBytes: 4096 })]),
      '--output-dir', staged1,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(p1.status, 0, p1.stderr);
  const res1 = JSON.parse(p1.stdout);
  assert.equal(res1.sequence, 1);
  assert.equal(res1.legacyMirror.compatMirror, true);
  assert.equal(res1.legacyMirror.authoritative, false);
  assert.ok(readFileSync(join(staged1, 'channel.v3.json'), 'utf8').includes('"schema":3'));

  // Promote v2.200.0-canary.2 (seq 2) via CLI
  const p2 = spawnSync(
    process.execPath,
    [
      scriptPath, 'promote',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.200.0-canary.2-binaries',
      '--candidate-id', 'cand-201',
      '--platform-version', '2.200.0-canary.2',
      '--launcher-version', '2.200.0-canary.2',
      '--release-index-sha256', 'c'.repeat(64),
      '--binaries-json', JSON.stringify([makeBinaryEntry({ version: '2.200.0-canary.2', shaHex: 'd'.repeat(64), sizeBytes: 4096 })]),
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(p2.status, 0, p2.stderr);
  const res2 = JSON.parse(p2.stdout);
  assert.equal(res2.sequence, 2);

  // Forward-only rollback from seq 2 back to v2.200.0-canary.1 as seq 3 via CLI
  const rb = spawnSync(
    process.execPath,
    [
      scriptPath, 'rollback',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--failed-head-sha', res2.commitSha,
      '--target-tag', 'v2.200.0-canary.1-binaries',
      '--target-candidate-id', 'cand-200',
      '--target-platform-version', '2.200.0-canary.1',
      '--target-launcher-version', '2.200.0-canary.1',
      '--target-release-index-sha256', 'a'.repeat(64),
      '--binaries-json', JSON.stringify([makeBinaryEntry({ version: '2.200.0-canary.1', shaHex: 'b'.repeat(64), sizeBytes: 4096 })]),
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(rb.status, 0, rb.stderr);
  const res3 = JSON.parse(rb.stdout);
  assert.equal(res3.sequence, 3);
  assert.equal(res3.platformVersion, '2.200.0-canary.1');
  assert.equal(res3.legacyMirror.sourceCommit, res3.commitSha);

  // Zero-target-flag rollback auto-resolves previousPointerCommit (res2 -> seq 4).
  const autoRb = spawnSync(
    process.execPath,
    [
      scriptPath, 'rollback',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--failed-head-sha', res3.commitSha,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(autoRb.status, 0, autoRb.stderr);
  const res4 = JSON.parse(autoRb.stdout);
  assert.equal(res4.sequence, 4);
  assert.equal(res4.tag, 'v2.200.0-canary.2-binaries');
  assert.equal(res4.platformVersion, '2.200.0-canary.2');
  assert.equal(res4.releaseIndexSha256, 'c'.repeat(64));
  assert.equal(res4.legacyMirror.sourceCommit, res4.commitSha);

  // Partial target flags must fail closed instead of mixing release metadata.
  const partialRb = spawnSync(
    process.execPath,
    [
      scriptPath, 'rollback',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--failed-head-sha', res4.commitSha,
      '--target-tag', 'v2.200.0-canary.1-binaries',
    ],
    { encoding: 'utf8', env },
  );
  assert.notEqual(partialRb.status, 0);
  assert.match(partialRb.stderr, /either all explicit --target-\* \/ binaries flags or none/);

  // Auto-resolve rollback from a genesis pointer (empty previousPointerCommit) must fail closed.
  const genesisRb = spawnSync(
    process.execPath,
    [
      scriptPath, 'rollback',
      '--channel', 'canary',
      '--repo-dir', workA,
      '--remote', 'origin',
    ],
    { encoding: 'utf8', env },
  );
  // Note: res4 has previousPointerCommit=res3, so create a fresh genesis channel on stable to test genesis refusal.
  assert.equal(genesisRb.status, 0, genesisRb.stderr);
  const g1 = spawnSync(
    process.execPath,
    [
      scriptPath, 'promote',
      '--channel', 'stable',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.300.0-binaries',
      '--candidate-id', 'cand-300',
      '--platform-version', '2.300.0',
      '--launcher-version', '2.300.0',
      '--release-index-sha256', 'e'.repeat(64),
      '--binaries-json', JSON.stringify([makeBinaryEntry({ version: '2.300.0', shaHex: 'f'.repeat(64), sizeBytes: 4096 })]),
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(g1.status, 0, g1.stderr);
  const g1Res = JSON.parse(g1.stdout);
  const g1Rb = spawnSync(
    process.execPath,
    [
      scriptPath, 'rollback',
      '--channel', 'stable',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--failed-head-sha', g1Res.commitSha,
    ],
    { encoding: 'utf8', env },
  );
  assert.notEqual(g1Rb.status, 0);
  assert.match(g1Rb.stderr, /no valid distinct previousPointerCommit/);
});

test('S-469.4 prepare-bootstrap -> promote reuses exact bytes, rejects sequence drift, and readPointerFilesAtCommit preserves raw bytes without newline normalization', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-pointer-raw-bytes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { workA } = initBareAndClone(root);
  const kp = makeKeyPair();
  const scriptPath = fileURLToPath(new URL('./promote-channel-pointer.mjs', import.meta.url));
  const env = {
    ...process.env,
    RELEASE_INDEX_SIGNING_KEY: kp.encodedPrivateKey,
    KB_CREATE_RELEASE_INDEX_PUBLIC_KEY: kp.rawPublicKey,
  };

  // 1) prepare-bootstrap -> promote reuses exact signed bootstrap bytes.
  const assetsDir = join(root, 'upload-assets');
  const prep1 = spawnSync(
    process.execPath,
    [
      scriptPath, 'prepare-bootstrap',
      '--channel', 'stable',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.400.0-binaries',
      '--candidate-id', 'cand-400',
      '--platform-version', '2.400.0',
      '--launcher-version', '2.400.0',
      '--release-index-sha256', 'a'.repeat(64),
      '--binaries-json', JSON.stringify([makeBinaryEntry({ version: '2.400.0', shaHex: 'b'.repeat(64), sizeBytes: 4096 })]),
      '--output-dir', assetsDir,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(prep1.status, 0, prep1.stderr);
  const prep1Res = JSON.parse(prep1.stdout);
  assert.equal(prep1Res.sequence, 1);

  const prom1 = spawnSync(
    process.execPath,
    [
      scriptPath, 'promote',
      '--channel', 'stable',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.400.0-binaries',
      '--candidate-id', 'cand-400',
      '--platform-version', '2.400.0',
      '--launcher-version', '2.400.0',
      '--release-index-sha256', 'a'.repeat(64),
      '--bootstrap-path', join(assetsDir, 'launcher-bootstrap.json'),
      '--bootstrap-sig-path', join(assetsDir, 'launcher-bootstrap.json.sig'),
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(prom1.status, 0, prom1.stderr);
  const prom1Res = JSON.parse(prom1.stdout);
  assert.equal(prom1Res.launcherBootstrapSha256, prep1Res.launcherBootstrapSha256);

  // Reusing a stale sequence bootstrap after seq 1 must fail closed.
  const staleProm = spawnSync(
    process.execPath,
    [
      scriptPath, 'promote',
      '--channel', 'stable',
      '--repo-dir', workA,
      '--remote', 'origin',
      '--tag', 'v2.400.0-binaries',
      '--candidate-id', 'cand-400',
      '--platform-version', '2.400.0',
      '--launcher-version', '2.400.0',
      '--release-index-sha256', 'a'.repeat(64),
      '--bootstrap-path', join(assetsDir, 'launcher-bootstrap.json'),
      '--bootstrap-sig-path', join(assetsDir, 'launcher-bootstrap.json.sig'),
    ],
    { encoding: 'utf8', env },
  );
  assert.notEqual(staleProm.status, 0);
  assert.match(staleProm.stderr, /concurrent promotion detected/);

  // 2) Raw committed bytes without trailing newline must be returned verbatim (no added newline).
  const noNlArtifacts = buildSignedV3PointerArtifacts({
    channel: 'canary',
    tag: 'v2.401.0-canary.1-binaries',
    candidateId: 'cand-401',
    platformVersion: '2.401.0-canary.1',
    launcherVersion: '2.401.0-canary.1',
    sequence: 1,
    releaseIndexSha256: 'c'.repeat(64),
    binaries: [makeBinaryEntry({ version: '2.401.0-canary.1', shaHex: 'd'.repeat(64), sizeBytes: 4096 })],
    previousPointerCommit: '',
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  // Strip trailing newline from channel.v3.json and bootstrap sig, preserving exact bytes.
  const rawChannelBytes = noNlArtifacts.channelV3Bytes.subarray(0, noNlArtifacts.channelV3Bytes.length - 1);
  const rawSigBytes = Buffer.from(noNlArtifacts.launcherBootstrapSig.trimEnd(), 'utf8');
  const pushedNoNl = pushPointerBranchCas({
    repoDir: workA,
    channel: 'canary',
    expectedParentSha: '',
    commitMessage: 'no-trailing-newline test',
    files: {
      'channel.v3.json': rawChannelBytes,
      'launcher-bootstrap.json': noNlArtifacts.launcherBootstrapBytes,
      'launcher-bootstrap.json.sig': rawSigBytes,
    },
  });
  const readBack = readPointerFilesAtCommit({ repoDir: workA, channel: 'canary', commitSha: pushedNoNl.commitSha });
  assert.deepEqual(readBack.channelV3Bytes, rawChannelBytes);
  assert.equal(readBack.launcherBootstrapSig, rawSigBytes.toString('utf8'));
});
