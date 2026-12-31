import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CANDIDATE_MANIFEST_SCHEMA_VERSION,
  buildCandidateManifest,
  computeBundleDirectoryStats,
  resolveCandidateChannelAndVersion,
  serializeCandidateManifest,
  signCandidateManifest,
  verifyCandidateBundleAgainstManifest,
  verifyCandidateManifestSignature,
  writeCandidateManifest,
} from './candidate-manifest.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encodedPrivateKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const rawPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { encodedPrivateKey, rawPublicKey };
}

function makeArchiveFixture(root) {
  const bundlePath = join(root, 'candidate-bundle.tar.gz');
  const bundleBytes = Buffer.from('immutable-candidate-bundle-bytes-v1');
  writeFileSync(bundlePath, bundleBytes);
  const manifest = buildCandidateManifest({
    candidateId: 'cand-9f2a1c',
    commitSha: 'a'.repeat(40),
    version: '2.123.0',
    channel: 'stable',
    repository: 'kb-labs-team/kb-labs',
    workflowRunId: '123456789',
    workflowRunAttempt: 1,
    artifactId: '987654321',
    artifactSize: bundleBytes.length,
    bundleDigest: sha(bundleBytes),
    extractedManifestDigest: sha(Buffer.from('bundle.sha256-bytes')),
    planSha256: sha(Buffer.from('plan.json-bytes')),
  });
  return { bundlePath, bundleBytes, manifest };
}

test('S-469.1 buildCandidateManifest emits schemaVersion 1 with all required binding fields', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest, bundlePath } = makeArchiveFixture(root);

  assert.equal(manifest.schemaVersion, CANDIDATE_MANIFEST_SCHEMA_VERSION);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.candidateId, 'cand-9f2a1c');
  assert.equal(manifest.commitSha, 'a'.repeat(40));
  assert.equal(manifest.version, '2.123.0');
  assert.equal(manifest.channel, 'stable');
  assert.equal(manifest.repository, 'kb-labs-team/kb-labs');
  assert.equal(manifest.workflowRunId, '123456789');
  assert.equal(manifest.workflowRunAttempt, 1);
  assert.equal(manifest.artifactId, '987654321');
  assert.ok(manifest.artifactSize > 0);
  assert.match(manifest.bundleDigest, /^[a-f0-9]{64}$/);
  assert.match(manifest.extractedManifestDigest, /^[a-f0-9]{64}$/);
  assert.match(manifest.planSha256, /^[a-f0-9]{64}$/);

  const verified = verifyCandidateBundleAgainstManifest(manifest, bundlePath);
  assert.equal(verified.verified, true);
  assert.equal(verified.mode, 'archive');
});

test('S-469.1 verifyCandidateBundleAgainstManifest fails closed on tampered bytes, size, or manifest fields', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-tamper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest, bundlePath } = makeArchiveFixture(root);
  const kp = makeKeyPair();

  const manifestBytes = Buffer.from(serializeCandidateManifest(manifest), 'utf8');
  const signed = signCandidateManifest(manifestBytes, kp.encodedPrivateKey, kp.rawPublicKey);
  assert.equal(signed.signed, true);
  assert.equal(verifyCandidateManifestSignature(manifestBytes, signed.signature, kp.rawPublicKey), true);

  // Valid signed manifest + matching archive passes.
  assert.equal(
    verifyCandidateBundleAgainstManifest(manifest, bundlePath, {
      manifestBytes,
      signature: signed.signature,
      expectedPublicKey: kp.rawPublicKey,
    }).verified,
    true,
  );

  // Tampered manifest field fails signature verification.
  const tamperedManifest = { ...manifest, version: '9.9.9' };
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(tamperedManifest, bundlePath, {
      manifestBytes: Buffer.from(serializeCandidateManifest(tamperedManifest), 'utf8'),
      signature: signed.signature,
      expectedPublicKey: kp.rawPublicKey,
    }),
    /invalid candidate-manifest\.json Ed25519 signature/,
  );

  // Half-configured signature check fails closed.
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(manifest, bundlePath, {
      manifestBytes,
      signature: signed.signature,
      expectedPublicKey: '',
    }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required/,
  );
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(manifest, bundlePath, {
      manifestBytes,
      signature: '',
      expectedPublicKey: kp.rawPublicKey,
    }),
    /candidate-manifest\.json\.sig is required/,
  );

  // Tampered bundle bytes (same length) fail digest verification.
  writeFileSync(bundlePath, Buffer.from('immutable-candidate-bundle-bytes-v2'));
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(manifest, bundlePath),
    /digest mismatch/,
  );

  // Tampered bundle size fails size verification.
  writeFileSync(bundlePath, Buffer.from('short'));
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(manifest, bundlePath),
    /size mismatch/,
  );

  // Extra unexpected field fails manifest validation.
  assert.throws(
    () => verifyCandidateBundleAgainstManifest({ ...manifest, evil: true }, bundlePath),
    /unexpected field: evil/,
  );
});

test('S-469.1 verifyCandidateBundleAgainstManifest validates directory bundles against provenance and bundle.sha256', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-dir-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundleDir = join(root, 'bundle');
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, 'release-index.json'), '{"platforms":[{"id":"platform","version":"2.123.0"}]}\n');
  writeFileSync(join(bundleDir, 'bundle.sha256'), `${sha(Buffer.from('index'))}  ./release-index.json\n`);
  const bundleDigest = 'b'.repeat(64);
  writeFileSync(join(bundleDir, 'provenance.json'), JSON.stringify({
    candidateId: 'cand-dir-1',
    commit: 'c'.repeat(40),
    version: '2.123.0',
    channel: 'stable',
    workflowRunId: '555',
    bundleDigest,
  }, null, 2));
  const stats = computeBundleDirectoryStats(bundleDir);
  const manifest = buildCandidateManifest({
    candidateId: 'cand-dir-1',
    commitSha: 'c'.repeat(40),
    version: '2.123.0',
    channel: 'stable',
    repository: 'kb-labs-team/kb-labs',
    workflowRunId: '555',
    workflowRunAttempt: 2,
    artifactId: '777',
    artifactSize: stats.artifactSize,
    bundleDigest,
    extractedManifestDigest: stats.extractedManifestDigest,
    planSha256: 'd'.repeat(64),
  });

  const ok = verifyCandidateBundleAgainstManifest(manifest, bundleDir);
  assert.equal(ok.verified, true);
  assert.equal(ok.mode, 'directory');

  // Tamper release-index.json size/contents.
  writeFileSync(join(bundleDir, 'release-index.json'), '{"tampered":true}\n');
  assert.throws(
    () => verifyCandidateBundleAgainstManifest(manifest, bundleDir),
    /size mismatch|digest mismatch/,
  );
});

test('S-469.1 writeCandidateManifest honors the 4-state signing gate truth table', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest } = makeArchiveFixture(root);
  const kp = makeKeyPair();

  // Unset + Unset -> frozen v2 compat, NO .sig emitted
  const compatOut = join(root, 'compat.json');
  const compatRes = writeCandidateManifest({ outputPath: compatOut, manifest });
  assert.equal(compatRes.signed, false);
  assert.equal(compatRes.mode, 'frozen-v2-compat');
  assert.equal(existsSync(`${compatOut}.sig`), false);

  // Half-configured states throw
  assert.throws(
    () => writeCandidateManifest({ outputPath: join(root, 'h1.json'), manifest, expectedPublicKey: kp.rawPublicKey }),
    /RELEASE_INDEX_SIGNING_KEY is required/,
  );
  assert.throws(
    () => writeCandidateManifest({ outputPath: join(root, 'h2.json'), manifest, signingKey: kp.encodedPrivateKey }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required/,
  );

  // Set + Set -> signed-v3 with verified .sig
  const signedOut = join(root, 'signed.json');
  const signedRes = writeCandidateManifest({
    outputPath: signedOut,
    manifest,
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
  });
  assert.equal(signedRes.signed, true);
  assert.equal(signedRes.mode, 'signed-v3');
  assert.equal(existsSync(`${signedOut}.sig`), true);

  // Explicit --allow-unsigned (post-build pre-sign mode) succeeds even when only publicKey is set.
  const preSignOut = join(root, 'presign.json');
  const preSignRes = writeCandidateManifest({
    outputPath: preSignOut,
    manifest,
    expectedPublicKey: kp.rawPublicKey,
    allowUnsigned: true,
  });
  assert.equal(preSignRes.signed, false);
  assert.equal(preSignRes.mode, 'unsigned-pre-sign');
  assert.equal(existsSync(`${preSignOut}.sig`), false);
});

test('S-469.1 accepts preflight workflowRunId and CLI --allow-unsigned without signing key', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kp = makeKeyPair();
  const bundleDir = join(root, 'bundle');
  mkdirSync(bundleDir, { recursive: true });
  writeFileSync(join(bundleDir, 'release-index.json'), '{"platforms":[{"id":"platform","version":"2.123.0"}]}\n');
  writeFileSync(join(bundleDir, 'bundle.sha256'), `${sha(Buffer.from('index'))}  ./release-index.json\n`);
  writeFileSync(join(bundleDir, 'provenance.json'), JSON.stringify({
    candidateId: 'cand-preflight-1',
    commit: 'a'.repeat(40),
    version: '2.123.0',
    channel: 'stable',
    workflowRunId: 'preflight-a1b2c3d',
    bundleDigest: 'b'.repeat(64),
  }));

  const manifestPath = join(root, 'candidate-manifest.json');
  const scriptPath = fileURLToPath(new URL('./candidate-manifest.mjs', import.meta.url));
  const res = spawnSync(
    process.execPath,
    [
      scriptPath, 'emit',
      '--bundle-dir', bundleDir,
      '--output', manifestPath,
      '--allow-unsigned',
      '--workflow-run-id', 'preflight-a1b2c3d',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        RELEASE_INDEX_SIGNING_KEY: '',
        KB_CREATE_RELEASE_INDEX_PUBLIC_KEY: kp.rawPublicKey,
      },
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.signed, false);
  assert.equal(parsed.mode, 'unsigned-pre-sign');
  assert.equal(existsSync(`${manifestPath}.sig`), false);
  const emitted = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(emitted.workflowRunId, 'preflight-a1b2c3d');
});

test('S-469.2 resolveCandidateChannelAndVersion reads strictly from manifest regardless of opaque candidate tag', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-cand-manifest-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stableManifest = buildCandidateManifest({
    candidateId: 'cand-opaque-991a',
    commitSha: 'e'.repeat(40),
    version: '2.124.0',
    channel: 'stable',
    repository: 'kb-labs-team/kb-labs',
    workflowRunId: '101',
    workflowRunAttempt: 1,
    artifactId: '202',
    artifactSize: 12,
    bundleDigest: '1'.repeat(64),
    extractedManifestDigest: '2'.repeat(64),
    planSha256: '3'.repeat(64),
  });
  const canaryManifest = buildCandidateManifest({
    ...stableManifest,
    candidateId: 'cand-opaque-991b',
    version: '2.124.0-canary.42',
    channel: 'canary',
  });

  assert.deepEqual(resolveCandidateChannelAndVersion(stableManifest), {
    channel: 'stable',
    version: '2.124.0',
  });
  assert.deepEqual(resolveCandidateChannelAndVersion(canaryManifest), {
    channel: 'canary',
    version: '2.124.0-canary.42',
  });

  // CLI resolve succeeds on opaque candidateId manifest and returns JSON.
  const manifestPath = join(root, 'candidate-manifest.json');
  writeCandidateManifest({ outputPath: manifestPath, manifest: stableManifest });
  const scriptPath = fileURLToPath(new URL('./candidate-manifest.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [scriptPath, 'resolve', '--manifest', manifestPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { channel: 'stable', version: '2.124.0' });
});
