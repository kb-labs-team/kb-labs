import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RELEASE_TRAIN_MANIFEST_SCHEMA,
  RELEASE_TRAIN_ROLLBACK_SCHEMA,
  assertValidReleaseTrainManifest,
  assertValidRollbackReceipt,
  computePlanSha256,
  generateCompatibilityMatrix,
  renderCompatibilityMatrixMarkdown,
  resolveBreakingChanges,
  validateReleaseTrainManifest,
  validateRollbackReceipt,
} from '../release-train-manifest.mjs';

const FULL_SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';
const PREV_SHA = '1111111122222222333333334444444455555555';
const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const HEX64_C = 'c'.repeat(64);
const HEX64_D = 'd'.repeat(64);
const HEX64_E = 'e'.repeat(64);
const HEX64_F = 'f'.repeat(64);

function makeValidManifest(overrides = {}) {
  return {
    schema: RELEASE_TRAIN_MANIFEST_SCHEMA,
    trainId: 'platform-1.8.0-canary.42-a1b2c3d',
    channel: 'canary',
    version: '1.8.0-canary.42',
    commit: FULL_SHA,
    planSha256: HEX64_A,
    previousTrainId: 'platform-1.8.0-canary.41-1111111',
    platform: {
      candidateId: 'cand-42',
      runId: '100042',
      bundleSha256: HEX64_B,
      releaseIndexSha256: HEX64_C,
    },
    images: {
      manifest: 'platform-images.json',
      sha256: HEX64_D,
      count: 8,
    },
    native: {
      manifest: 'studio-native-macos.json',
      sha256: HEX64_E,
    },
    marketplace: {
      releaseId: null,
      manifestSha256: null,
      published: [],
      reused: [
        {
          package: '@kb-labs/adapters-fs',
          version: '2.122.0',
          sha256: HEX64_F,
          integrity: 'sha256-AAAA',
        },
      ],
      defaultPins: [
        {
          package: '@kb-labs/adapters-fs',
          version: '2.122.0',
          sha256: HEX64_F,
          integrity: 'sha256-AAAA',
          source: { kind: 'registry', url: 'https://registry.example.test' },
        },
      ],
    },
    changelog: {
      from: PREV_SHA,
      to: FULL_SHA,
      sha256: HEX64_A,
    },
    evidence: [
      { kind: 'smoke', name: 'canary-smoke.json', sha256: HEX64_B },
    ],
    previousPointers: {
      platform: '1.8.0-canary.41',
      images: '1.8.0-canary.41',
    },
    state: 'promoted',
    ...overrides,
  };
}

test('computePlanSha256 is deterministic across object key ordering', () => {
  const h1 = computePlanSha256({ b: 2, a: { y: 1, x: 0 } });
  const h2 = computePlanSha256({ a: { x: 0, y: 1 }, b: 2 });
  assert.equal(h1, h2);
  assert.match(h1, /^[a-f0-9]{64}$/);
});

test('validateReleaseTrainManifest accepts valid zero-publish canary manifest and rejects invalid image count or overlap', () => {
  const valid = makeValidManifest();
  assert.deepEqual(validateReleaseTrainManifest(valid), { valid: true, errors: [] });
  assert.equal(assertValidReleaseTrainManifest(valid), valid);

  const badImages = makeValidManifest({
    images: { manifest: 'platform-images.json', sha256: HEX64_D, count: 7 },
  });
  const badImagesRes = validateReleaseTrainManifest(badImages);
  assert.equal(badImagesRes.valid, false);
  assert.ok(badImagesRes.errors.some((e) => e.includes('images.count must be 8')));

  const overlap = makeValidManifest({
    marketplace: {
      releaseId: 'mp-1',
      manifestSha256: HEX64_F,
      published: [{ package: '@kb-labs/adapters-fs', version: '2.123.0', sha256: HEX64_F }],
      reused: [{ package: '@kb-labs/adapters-fs', version: '2.122.0', sha256: HEX64_F }],
      defaultPins: [],
    },
  });
  const overlapRes = validateReleaseTrainManifest(overlap);
  assert.equal(overlapRes.valid, false);
  assert.ok(overlapRes.errors.some((e) => e.includes('both marketplace.published and marketplace.reused')));
});

test('validateReleaseTrainManifest rejects prerelease versions on stable channel and missing manifest digest when published is non-empty', () => {
  const stableWithPrerelease = makeValidManifest({
    channel: 'stable',
    version: '1.8.0-canary.42',
    marketplace: {
      releaseId: 'mp-stable-1',
      manifestSha256: HEX64_F,
      published: [{ package: '@kb-labs/commit', version: '2.10.0-canary.1', sha256: HEX64_F }],
      reused: [],
      defaultPins: [],
    },
  });
  const res = validateReleaseTrainManifest(stableWithPrerelease);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('stable train cannot use prerelease version')));
  assert.ok(res.errors.some((e) => e.includes('cannot use prerelease version 2.10.0-canary.1 on stable channel')));

  const missingManifestDigest = makeValidManifest({
    marketplace: {
      releaseId: null,
      manifestSha256: null,
      published: [{ package: '@kb-labs/commit', version: '2.10.0', sha256: HEX64_F }],
      reused: [],
      defaultPins: [],
    },
  });
  const res2 = validateReleaseTrainManifest(missingManifestDigest);
  assert.equal(res2.valid, false);
  assert.ok(res2.errors.some((e) => e.includes('marketplace.releaseId is required')));
  assert.ok(res2.errors.some((e) => e.includes('marketplace.manifestSha256 must be a 64-character hex')));

  const unverifiedManual = makeValidManifest({
    state: 'staged',
    platform: {
      candidateId: 'unverified-manual',
      runId: '100042',
      bundleSha256: HEX64_B,
      releaseIndexSha256: HEX64_C,
    },
  });
  const res3 = validateReleaseTrainManifest(unverifiedManual);
  assert.equal(res3.valid, false);
  assert.ok(res3.errors.some((e) => e.includes('unverified-manual')));

  const copiedPlanDigest = makeValidManifest({
    state: 'staged',
    planSha256: HEX64_A,
    platform: {
      candidateId: 'cand-42',
      runId: '100042',
      bundleSha256: HEX64_B,
      releaseIndexSha256: HEX64_A,
    },
  });
  const res4 = validateReleaseTrainManifest(copiedPlanDigest);
  assert.equal(res4.valid, false);
  assert.ok(res4.errors.some((e) => e.includes('must not equal planSha256')));
});

test('validateRollbackReceipt enforces separate kb.release-train-rollback/1 schema and immutable artifact retention', () => {
  const receipt = {
    schema: RELEASE_TRAIN_ROLLBACK_SCHEMA,
    receiptId: 'rb-42-1',
    trainId: 'platform-1.8.0-canary.42-a1b2c3d',
    targetTrainId: 'platform-1.8.0-canary.41-1111111',
    channel: 'canary',
    status: 'completed',
    executedAt: '2026-12-22T14:00:00.000Z',
    reason: 'Canary smoke failed on gateway health check',
    restoredPointers: { platform: '1.8.0-canary.41' },
    compensatedTracks: [
      { track: 'platform', action: 'keep-previous-pointer', status: 'skipped' },
      { track: 'marketplace', action: 'restore-channel-pointer', status: 'restored' },
    ],
    retainedImmutableArtifacts: true,
  };
  assert.deepEqual(validateRollbackReceipt(receipt), { valid: true, errors: [] });
  assert.equal(assertValidRollbackReceipt(receipt), receipt);

  const badReceipt = { ...receipt, retainedImmutableArtifacts: false };
  const badRes = validateRollbackReceipt(badReceipt);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some((e) => e.includes('retainedImmutableArtifacts must be true')));
});

test('compatibilityMatrix supports drop-in non-breaking release and renders matching markdown table', () => {
  const breakingChanges = resolveBreakingChanges({
    detected: [{ target: '@kb-labs/commit', breaking: false, reason: 'feat commit', source: 'commit' }],
  });
  const matrix = generateCompatibilityMatrix({
    platformVersion: '1.8.0',
    sdkVersion: '2.4.0',
    artifacts: [
      { target: '@kb-labs/commit', kind: 'plugin', version: '2.10.0' },
      { target: '@kb-labs/adapters-fs', kind: 'adapter', version: '2.122.0' },
    ],
    breakingChanges,
  });

  assert.equal(matrix.upgradeClass, 'drop-in');
  assert.equal(matrix.entries.length, 2);
  assert.ok(matrix.entries.every((e) => e.status === 'compatible' && e.breaking === false));

  const manifest = makeValidManifest({
    channel: 'stable',
    version: '1.8.0',
    marketplace: {
      releaseId: null,
      manifestSha256: null,
      published: [],
      reused: [],
      defaultPins: [],
    },
    breakingChanges,
    compatibilityMatrix: matrix,
  });
  assert.deepEqual(validateReleaseTrainManifest(manifest), { valid: true, errors: [] });

  const md = renderCompatibilityMatrixMarkdown(matrix);
  assert.match(md, /### Compatibility Matrix \(`drop-in`\)/);
  assert.match(md, /\| @kb-labs\/commit \| plugin \| 2\.10\.0 \| >=1\.8\.0 \| >=2\.4\.0 \| compatible \| no \| — \|/);
});

test('breaking release tightens upgradeClass and status, and rejects inconsistent drop-in claim', () => {
  const breakingChanges = resolveBreakingChanges({
    detected: [
      {
        target: '@kb-labs/adapters-fs',
        breaking: true,
        reason: 'major bump detected',
        migrationHint: 'Upgrade config storage.root to v3 layout',
        source: 'semver',
      },
    ],
  });
  const matrix = generateCompatibilityMatrix({
    platformVersion: '2.0.0',
    sdkVersion: '3.0.0',
    artifacts: [
      { target: '@kb-labs/adapters-fs', kind: 'adapter', version: '3.0.0' },
      { target: '@kb-labs/commit', kind: 'plugin', version: '2.10.0' },
    ],
    breakingChanges,
  });

  assert.equal(matrix.upgradeClass, 'breaking-migration');
  const fsEntry = matrix.entries.find((e) => e.target === '@kb-labs/adapters-fs');
  assert.equal(fsEntry.breaking, true);
  assert.equal(fsEntry.status, 'requires-update');
  assert.equal(fsEntry.migrationHint, 'Upgrade config storage.root to v3 layout');

  const commitEntry = matrix.entries.find((e) => e.target === '@kb-labs/commit');
  assert.equal(commitEntry.breaking, false);
  assert.equal(commitEntry.status, 'compatible');

  const badManifest = makeValidManifest({
    channel: 'stable',
    version: '2.0.0',
    marketplace: { releaseId: null, manifestSha256: null, published: [], reused: [], defaultPins: [] },
    compatibilityMatrix: { ...matrix, upgradeClass: 'drop-in' },
  });
  const badRes = validateReleaseTrainManifest(badManifest);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.errors.some((e) => e.includes('cannot be "drop-in"')));
});

test('explicit breaking/non-breaking overrides win over auto-detected commit and semver signals', () => {
  const matrix = generateCompatibilityMatrix({
    platformVersion: '1.9.0',
    sdkVersion: '2.5.0',
    artifacts: [
      { target: '@kb-labs/commit', kind: 'plugin', version: '2.11.0' },
      { target: '@kb-labs/adapters-fs', kind: 'adapter', version: '3.0.0' },
    ],
    detectedBreakingChanges: [
      { target: '@kb-labs/commit', breaking: false, reason: 'minor feat', source: 'commit' },
      { target: '@kb-labs/adapters-fs', breaking: true, reason: 'semver major', source: 'semver' },
    ],
    explicitBreakingChanges: [
      {
        target: '@kb-labs/commit',
        breaking: true,
        reason: 'CLI flag removed',
        migrationHint: 'Use --json instead of --format json',
      },
      {
        target: '@kb-labs/adapters-fs',
        breaking: false,
        reason: 'backward-compatible re-export retained',
      },
    ],
  });

  assert.equal(matrix.upgradeClass, 'breaking-migration');
  const commit = matrix.entries.find((e) => e.target === '@kb-labs/commit');
  const fs = matrix.entries.find((e) => e.target === '@kb-labs/adapters-fs');
  assert.equal(commit.breaking, true);
  assert.equal(commit.status, 'requires-update');
  assert.equal(commit.migrationHint, 'Use --json instead of --format json');
  assert.equal(fs.breaking, false);
  assert.equal(fs.status, 'compatible');

  const resolved = resolveBreakingChanges({
    detected: [{ target: '@kb-labs/adapters-fs', breaking: true, reason: 'semver major', source: 'semver' }],
    explicit: [{ target: '@kb-labs/adapters-fs', breaking: false, reason: 'compat verified' }],
  });
  assert.deepEqual(resolved, [
    {
      target: '@kb-labs/adapters-fs',
      breaking: false,
      reason: 'compat verified',
      source: 'explicit',
    },
  ]);
});
