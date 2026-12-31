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
  resolveConsumerVerificationGate,
  resolveSigningGate,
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

test('verifyKeyPairMatches and resolveSigningGate enforce the strict 4-state signing truth table', () => {
  const kp1 = makeKeyPair();
  const kp2 = makeKeyPair();

  // Half-configured (Unset+Set) and (Set+Unset) MUST FAIL CLOSED on both channels.
  assert.throws(
    () => verifyKeyPairMatches('', kp1.rawPublicKey, { channel: 'stable' }),
    /RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured/,
  );
  assert.throws(
    () => verifyKeyPairMatches(kp1.encodedPrivateKey, '', { channel: 'stable' }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured/,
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

  // Unset + Unset enters explicit frozen v2 compat mode on both canary and stable.
  assert.deepEqual(
    verifyKeyPairMatches('', '', { channel: 'canary' }),
    { configured: false, mode: 'frozen-v2-compat', publicKey: '', channel: 'canary' },
  );
  assert.deepEqual(
    verifyKeyPairMatches('', '', { channel: 'stable' }),
    { configured: false, mode: 'frozen-v2-compat', publicKey: '', channel: 'stable' },
  );

  // Set + Set enters signed-v3 mode when keypair matches.
  assert.deepEqual(
    verifyKeyPairMatches(kp1.encodedPrivateKey, kp1.rawPublicKey, { channel: 'stable' }),
    { configured: true, mode: 'signed-v3', publicKey: kp1.rawPublicKey, channel: 'stable' },
  );

  // resolveSigningGate is strictly 4-state: ALL half-configured states FAIL CLOSED.
  assert.deepEqual(
    resolveSigningGate({ signingKey: '', publicKey: '', bundleSigPresent: false }),
    { signed: false, mode: 'frozen-v2-compat', publicKey: '' },
  );
  assert.throws(
    () => resolveSigningGate({ signingKey: '', publicKey: '', bundleSigPresent: true }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when release-index\.json\.sig is present/,
  );
  assert.throws(
    () => resolveSigningGate({ signingKey: '', publicKey: kp1.rawPublicKey, bundleSigPresent: false }),
    /RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured/,
  );
  assert.throws(
    () => resolveSigningGate({ signingKey: '', publicKey: kp1.rawPublicKey, bundleSigPresent: true }),
    /RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured/,
  );
  assert.throws(
    () => resolveSigningGate({ signingKey: kp1.encodedPrivateKey, publicKey: '', bundleSigPresent: false }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured/,
  );
  assert.deepEqual(
    resolveSigningGate({ signingKey: kp1.encodedPrivateKey, publicKey: kp1.rawPublicKey, bundleSigPresent: false }),
    { signed: true, mode: 'signed-v3', publicKey: kp1.rawPublicKey },
  );

  // resolveConsumerVerificationGate handles verification-only jobs that hold only publicKey.
  assert.deepEqual(
    resolveConsumerVerificationGate({ publicKey: '', bundleSigPresent: false }),
    { verify: false, signed: false, mode: 'frozen-v2-compat', publicKey: '' },
  );
  assert.throws(
    () => resolveConsumerVerificationGate({ publicKey: '', bundleSigPresent: true }),
    /KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when release-index\.json\.sig is present/,
  );
  assert.throws(
    () => resolveConsumerVerificationGate({ publicKey: kp1.rawPublicKey, bundleSigPresent: false }),
    /release-index\.json\.sig is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured/,
  );
  assert.deepEqual(
    resolveConsumerVerificationGate({ publicKey: kp1.rawPublicKey, bundleSigPresent: true }),
    { verify: true, signed: true, mode: 'signed-v3', publicKey: kp1.rawPublicKey },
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
  const siblingManifestPath = join(root, 'candidate-manifest.json');
  const siblingV3IndexPath = join(root, 'release-index.v3.json');
  const v3IndexBytes = Buffer.from('{"schema":"kb.create.release-index/v3","platforms":[{"id":"platform","version":"1.2.3"}]}\n');
  writeFileSync(siblingV3IndexPath, v3IndexBytes);
  writeFileSync(siblingManifestPath, JSON.stringify({
    schemaVersion: 1,
    candidateId: 'platform-1.2.3-stable',
    commitSha: 'a'.repeat(40),
    version: '1.2.3',
    channel: 'stable',
    repository: 'kb-labs-team/kb-labs',
    workflowRunId: '999',
    workflowRunAttempt: 1,
    artifactId: '0',
    artifactSize: 1,
    bundleDigest: initialProvenance.bundleDigest,
    extractedManifestDigest: '0'.repeat(64),
    planSha256: '1'.repeat(64),
  }, null, 2));
  const signed = signAndSealCandidateBundle({
    bundleDir,
    signingKey: kp.encodedPrivateKey,
    expectedPublicKey: kp.rawPublicKey,
    channel: 'stable',
    manifestPath: siblingManifestPath,
    v3IndexPath: siblingV3IndexPath,
  });

  assert.equal(signed.signed, true);
  assert.equal(signed.signedManifestPath, siblingManifestPath);
  assert.equal(signed.signedV3IndexPath, siblingV3IndexPath);
  assert.ok(signed.signedArtifacts.includes('candidate-manifest.json'));
  assert.ok(signed.signedArtifacts.includes('release-index.v3.json'));
  assert.equal(
    verifyReleaseIndexSignature(
      v3IndexBytes,
      readFileSync(`${siblingV3IndexPath}.sig`, 'utf8'),
      kp.rawPublicKey,
    ),
    true,
  );
  const refreshedManifest = JSON.parse(readFileSync(siblingManifestPath, 'utf8'));
  assert.equal(refreshedManifest.bundleDigest, signed.bundleDigest);
  assert.notEqual(refreshedManifest.extractedManifestDigest, '0'.repeat(64));
  assert.ok(refreshedManifest.artifactSize > 1);
  assert.equal(
    verifyReleaseIndexSignature(
      readFileSync(siblingManifestPath),
      readFileSync(`${siblingManifestPath}.sig`, 'utf8'),
      kp.rawPublicKey,
    ),
    true,
  );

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
  const prepareJobIdx = buildRaw.indexOf('uses: ./.github/actions/release-build-preflight');
  const acceptanceJobIdx = buildRaw.indexOf('candidate-acceptance:');
  const signSealIdx = buildRaw.indexOf('.trusted-signing/tools/release/sign-and-seal-candidate-index.mjs sign-and-seal');
  const uploadBundleIdx = buildRaw.indexOf('- name: Upload immutable candidate bundle');
  const isolatedRcIdx = buildRaw.indexOf('- name: Run isolated RC install and update');
  assert.ok(prepareJobIdx !== -1 && acceptanceJobIdx > prepareJobIdx && guardIdx > acceptanceJobIdx,
    'unsigned prepare-candidate and candidate-acceptance barrier must precede secret-bearing signing job');
  assert.ok(guardIdx !== -1 && guardIdx < trustedCheckoutIdx && trustedCheckoutIdx < verifyKeyIdx,
    'protected master guard and trusted checkout must precede keypair check');
  assert.ok(verifyKeyIdx !== -1 && verifyKeyIdx < signSealIdx && signSealIdx < uploadBundleIdx,
    'keypair check must precede sign-and-seal, which must precede bundle upload');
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
  assert.match(buildRaw, /name:\s*candidate-manifest-\$\{\{\s*inputs\.candidate_id\s*\}\}/);
  assert.match(buildRaw, /--v3-index "\$GITHUB_WORKSPACE\/\.kb\/release\/release-index\.v3\.json"/);
  assert.match(buildRaw, /\.kb\/release\/release-index\.v3\.json\.sig/);
  assert.match(deliverRaw, /group:\s*release-promote-\$\{\{\s*inputs\.channel\s*\}\}/);
  assert.match(deliverRaw, /cancel-in-progress:\s*false/);
  assert.match(deliverRaw, /name:\s*candidate-manifest-\$\{\{\s*inputs\.candidate_id\s*\}\}/);
  assert.match(deliverRaw, /cp "\$RUNNER_TEMP\/candidate-manifest\/release-index\.v3\.json\.sig" \.kb\/release\/release-index\.v3\.json\.sig/);
  assert.match(deliverRaw, /signed-v3 delivery requires both release-index\.v3\.json and release-index\.v3\.json\.sig/);
  assert.match(deliverRaw, /checksums\.txt is missing release-index\.json entry/);
  assert.match(deliverRaw, /sign-and-seal-candidate-index\.mjs verify-sig/);
  assert.match(deliverRaw, /sign-and-seal-candidate-index\.mjs verify-consumer-gate/);
  assert.match(deliverRaw, /promote-channel-pointer\.mjs prepare-bootstrap/);
  assert.match(deliverRaw, /--bootstrap-path \.kb\/release\/upload-assets\/launcher-bootstrap\.json/);
  assert.match(deliverRaw, /promoted_head="\$\(node -p 'JSON\.parse\(process\.argv\[1\]\)\.commitSha' "\$promote_out"\)"/);
  assert.match(deliverRaw, /gh release upload "\$pointer_tag" "\$\{pointer_files\[@\]\}" --clobber/);
  assert.match(deliverRaw, /releases\/download\/binaries-\$\{CHANNEL\}\/\$\{asset\}/);
  assert.match(deliverRaw, /launcher-bootstrap\.json\.sig', bootstrapSigSha/);
  assert.match(deliverRaw, /release-index\.v3\.json\.sig', indexSigSha/);
  assert.match(deliverRaw, /promote-channel-pointer\.mjs promote/);
  assert.match(deliverRaw, /release-index\.json\.sig\\n/);
  assert.match(deliverRaw, /curl --fail --silent --show-error --location/);
  assert.match(deliverRaw, /verifyChannelV3Envelope/);
  const smokeIdx = deliverRaw.indexOf('- name: Run post-publish launcher smoke');
  const smokeBlock = deliverRaw.slice(smokeIdx, deliverRaw.indexOf('- name: Promote channel pointer via Git CAS'));
  assert.match(smokeBlock, /unset KB_CREATE_RELEASE_INDEX_PUBLIC_KEY/);
  assert.match(smokeBlock, /invalid release-index\.json Ed25519 signature/);
  assert.match(smokeBlock, /env -u KB_CREATE_RELEASE_INDEX_PUBLIC_KEY "\$binary" plan/);
});
