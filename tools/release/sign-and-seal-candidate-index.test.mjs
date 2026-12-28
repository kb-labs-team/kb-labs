import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCandidateBundle, verifyCandidateBundle } from '../../plugins/release/dist/shared/candidate-bundle.js';
import {
  signAndSealCandidateBundle,
  verifyKeyPairMatches,
  verifyReleaseIndexSignature,
} from './sign-and-seal-candidate-index.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function makeKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encodedPrivateKey = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const rawPublicKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { encodedPrivateKey, rawPublicKey };
}

test('verifyKeyPairMatches fails closed on stable when keys are missing or mismatched', () => {
  const kp1 = makeKeyPair();
  const kp2 = makeKeyPair();

  assert.throws(
    () => verifyKeyPairMatches('', kp1.rawPublicKey, { channel: 'stable' }),
    /RELEASE_INDEX_SIGNING_KEY is required for stable/,
  );
  assert.throws(
    () => verifyKeyPairMatches(kp1.encodedPrivateKey, '', { channel: 'stable' }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required for stable/,
  );
  assert.throws(
    () => verifyKeyPairMatches(kp1.encodedPrivateKey, kp2.rawPublicKey, { channel: 'stable' }),
    /does not match/,
  );
  assert.throws(
    () => verifyKeyPairMatches('', kp1.rawPublicKey, { channel: 'canary' }),
    /RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured/,
  );
  assert.throws(
    () => verifyKeyPairMatches(kp1.encodedPrivateKey, '', { channel: 'canary' }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured/,
  );
  assert.deepEqual(
    verifyKeyPairMatches('', '', { channel: 'canary' }),
    { configured: false, publicKey: '' },
  );
  assert.deepEqual(
    verifyKeyPairMatches(kp1.encodedPrivateKey, kp1.rawPublicKey, { channel: 'stable' }),
    { configured: true, publicKey: kp1.rawPublicKey },
  );
});

test('signAndSealCandidateBundle signs release-index.json, re-seals bundle, and passes verifyCandidateBundle', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'kb-sign-seal-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const npm = join(root, 'npm');
  const market = join(root, 'market');
  const bins = join(root, 'bins');
  mkdirSync(npm, { recursive: true });
  mkdirSync(market, { recursive: true });
  mkdirSync(bins, { recursive: true });

  const pkgBytes = Buffer.from('package bytes');
  writeFileSync(join(npm, 'example-1.2.3.tgz'), pkgBytes);
  writeFileSync(join(npm, 'manifest.json'), JSON.stringify([
    { name: 'example', version: '1.2.3', tarball: 'example-1.2.3.tgz', sha256: sha(pkgBytes) },
  ]));
  writeFileSync(join(market, 'manifest.json'), '[]');
  writeFileSync(join(market, 'marketplace-release-manifest.json'), '{}');
  writeFileSync(join(bins, 'kb-create-linux-amd64'), 'launcher');

  const indexPath = join(root, 'release-index.json');
  const indexBytes = Buffer.from('{"platforms":[{"id":"platform","version":"1.2.3"}]}\n');
  writeFileSync(indexPath, indexBytes);
  const binaryManifestPath = join(root, 'binary-manifest.json');
  writeFileSync(binaryManifestPath, JSON.stringify({
    binaries: [{ id: 'kb-create', os: 'linux', arch: 'amd64', filename: 'kb-create-linux-amd64', sha256: sha(Buffer.from('launcher')) }],
  }));

  const bundleDir = join(root, 'bundle');
  const initialProvenance = createCandidateBundle({
    candidateId: 'platform-1.2.3-stable',
    commit: 'a'.repeat(40),
    flow: 'platform',
    version: '1.2.3',
    channel: 'stable',
    gate: { policy: 'release-cases', result: 'passed', runId: '999' },
    workflowRunId: '999',
    artifactsDir: npm,
    releaseIndexPath: indexPath,
    binaryManifestPath,
    marketplaceArtifactsDir: market,
    binariesDir: bins,
    outputDir: bundleDir,
  });

  const kp = makeKeyPair();
  const signed = signAndSealCandidateBundle({
    bundleDir,
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
    channel: 'stable',
  });

  assert.equal(signed.signed, true);
  assert.notEqual(signed.bundleDigest, initialProvenance.bundleDigest);
  const sigText = readFileSync(join(bundleDir, 'release-index.json.sig'), 'utf8');
  assert.equal(verifyReleaseIndexSignature(indexBytes, sigText, kp.rawPublicKey), true);
  assert.throws(() => verifyReleaseIndexSignature(Buffer.from('tampered'), sigText, kp.rawPublicKey));

  const verified = verifyCandidateBundle(
    bundleDir,
    {
      expectedDigest: signed.bundleDigest,
      candidateId: 'platform-1.2.3-stable',
      commit: 'a'.repeat(40),
      flow: 'platform',
      version: '1.2.3',
    },
    { targetKind: 'public', promotionChannel: 'stable' },
  );
  assert.equal(verified.provenance.bundleDigest, signed.bundleDigest);

  // Tampering with release-index.json.sig invalidates bundle verification.
  writeFileSync(join(bundleDir, 'release-index.json.sig'), `${Buffer.alloc(64, 1).toString('base64')}\n`);
  assert.throws(() => verifyCandidateBundle(
    bundleDir,
    {
      expectedDigest: signed.bundleDigest,
      candidateId: 'platform-1.2.3-stable',
      commit: 'a'.repeat(40),
      flow: 'platform',
      version: '1.2.3',
    },
    { targetKind: 'public', promotionChannel: 'stable' },
  ));
});

test('release build and delivery workflows enforce end-to-end Ed25519 signing and clean smoke env', () => {
  const buildRaw = readFileSync(new URL('../../.github/workflows/release-build-candidate.yml', import.meta.url), 'utf8');
  const deliverRaw = readFileSync(new URL('../../.github/workflows/release-deliver-candidate.yml', import.meta.url), 'utf8');

  const guardIdx = buildRaw.indexOf('- name: Require protected master workflow before exposing signing key');
  const trustedCheckoutIdx = buildRaw.indexOf('- name: Checkout trusted signing tooling from workflow revision');
  const verifyKeyIdx = buildRaw.indexOf('.trusted-signing/tools/release/sign-and-seal-candidate-index.mjs verify-keypair');
  const buildPreflightIdx = buildRaw.indexOf('uses: ./.github/actions/release-build-preflight');
  const signSealIdx = buildRaw.indexOf('.trusted-signing/tools/release/sign-and-seal-candidate-index.mjs sign-and-seal');
  const uploadBundleIdx = buildRaw.indexOf('- name: Upload immutable candidate bundle');
  const isolatedRcIdx = buildRaw.indexOf('- name: Run isolated RC install and update');
  assert.ok(guardIdx !== -1 && guardIdx < trustedCheckoutIdx && trustedCheckoutIdx < verifyKeyIdx, 'protected master guard and trusted checkout must precede keypair check');
  assert.ok(verifyKeyIdx !== -1 && verifyKeyIdx < buildPreflightIdx, 'keypair check must precede binary build');
  assert.ok(signSealIdx !== -1 && buildPreflightIdx < signSealIdx && signSealIdx < uploadBundleIdx, 'sign-and-seal must run after build and before upload');
  assert.ok(signSealIdx < isolatedRcIdx, 'sign-and-seal must run before isolated RC verification');
  assert.match(
    buildRaw.slice(trustedCheckoutIdx, verifyKeyIdx),
    /ref:\s*\$\{\{\s*github\.sha\s*\}\}/,
    'trusted signing tooling must be checked out from github.sha, never inputs.commit_sha',
  );
  assert.doesNotMatch(
    buildRaw,
    /node tools\/release\/sign-and-seal-candidate-index\.mjs/,
    'signing steps must never run scripts from inputs.commit_sha checkout',
  );
  assert.match(
    buildRaw.slice(signSealIdx, uploadBundleIdx),
    /RELEASE_PREFLIGHT_COVERAGE:\s*hosted-only/,
    'sign-and-seal step must declare RELEASE_PREFLIGHT_COVERAGE: hosted-only',
  );

  assert.doesNotMatch(
    deliverRaw,
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY=.*>>\s*"\$GITHUB_ENV"/,
    'delivery workflow must never export KB_CREATE_RELEASE_INDEX_PUBLIC_KEY into GITHUB_ENV',
  );
  assert.match(deliverRaw, /sign-and-seal-candidate-index\.mjs verify-sig/);
  assert.match(deliverRaw, /release-index\.json\.sig\\n/);
  const smokeIdx = deliverRaw.indexOf('- name: Run post-publish launcher smoke');
  const smokeBlock = deliverRaw.slice(smokeIdx, deliverRaw.indexOf('- name: Remove run-owned canary registry'));
  assert.match(smokeBlock, /unset KB_CREATE_RELEASE_INDEX_PUBLIC_KEY/);
  assert.match(smokeBlock, /invalid release-index\.json Ed25519 signature/);
  assert.match(smokeBlock, /env -u KB_CREATE_RELEASE_INDEX_PUBLIC_KEY "\$binary" plan/);
});
