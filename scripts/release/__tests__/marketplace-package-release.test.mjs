import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAttestationManifest,
  checkUnchangedDefaults,
  computePackageInputFingerprint,
  computeSha256Hex,
  computeSha256Sri,
  generateCanaryVersion,
  loadOfficialAllowlist,
  packMarketplacePackageWithStampedVersion,
  planMarketplaceRelease,
  preflightMarketplaceBatch,
  promotePackageChannel,
  publishMarketplaceBatch,
  publishPackageToRegistry,
  resolveWorkspacePackageDir,
  rollbackPackageChannel,
  selectChangedMarketplacePackages,
  stampManifestVersionText,
  validateReleaseSelection,
  verifyPackedTarballIdentity,
  verifySha256Sri,
  withStampedPackageVersion,
} from '../marketplace-package-release.mjs';

const FULL_SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';

test('loadOfficialAllowlist loads configured adapters, eight official plugins, and excluded plugins', () => {
  const allowlist = loadOfficialAllowlist();
  assert.ok(allowlist.adapters.has('@kb-labs/adapters-fs'));
  assert.ok(allowlist.plugins.has('@kb-labs/commit'));
  assert.ok(allowlist.plugins.has('@kb-labs/workflow-studio'));
  assert.ok(allowlist.plugins.has('@kb-labs/quality'));
  assert.equal(allowlist.plugins.size, 8);
  assert.ok(!allowlist.excludedPlugins.has('@kb-labs/quality'));
  assert.ok(allowlist.excludedPlugins.has('@kb-labs/steward'));
  assert.ok(allowlist.excludedPlugins.has('@kb-labs/viewer'));
  assert.ok(allowlist.defaultAdapters.has('@kb-labs/adapters-fs'));
});

test('validateReleaseSelection accepts allowlisted official packages and rejects excluded/unauthorized/fixtures', () => {
  const allowlist = loadOfficialAllowlist();
  const ok = validateReleaseSelection({
    packages: ['@kb-labs/commit', '@kb-labs/quality', '@kb-labs/adapters-fs'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  });
  assert.deepEqual(ok.packages, ['@kb-labs/commit', '@kb-labs/quality', '@kb-labs/adapters-fs']);

  assert.throws(() => validateReleaseSelection({
    packages: ['@kb-labs/steward'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  }), /Excluded plugin/);

  assert.throws(() => validateReleaseSelection({
    packages: ['@kb-labs/viewer'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  }), /Excluded plugin/);

  assert.throws(() => validateReleaseSelection({
    packages: ['@evil/unauthorized'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  }), /not in the official Marketplace allowlist/);

  assert.throws(() => validateReleaseSelection({
    packages: ['@kb-labs/fixture-hello'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  }), /Fixture\/test package is forbidden/);

  assert.throws(() => validateReleaseSelection({
    packages: ['@kb-labs/commit', '@kb-labs/commit'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  }), /Duplicate package/);
});

test('generateCanaryVersion produces unique per-package <base>-canary.<build>.g<shortsha> versions', () => {
  const v1 = generateCanaryVersion({ baseVersion: '2.122.0', buildId: 1842, sourceSha: FULL_SHA });
  const v2 = generateCanaryVersion({ baseVersion: '2.122.0', buildId: 1843, sourceSha: FULL_SHA });
  const v3 = generateCanaryVersion({ baseVersion: '2.122.0-rc.1', buildId: 1842, sourceSha: FULL_SHA });
  assert.equal(v1, '2.122.0-canary.1842.ga1b2c3d');
  assert.equal(v2, '2.122.0-canary.1843.ga1b2c3d');
  assert.equal(v3, '2.122.0-canary.1842.ga1b2c3d');
  assert.notEqual(v1, v2);
  assert.throws(() => generateCanaryVersion({ baseVersion: 'not-semver', buildId: 1, sourceSha: FULL_SHA }), /Invalid base version/);
  assert.throws(() => generateCanaryVersion({ baseVersion: '1.0.0', buildId: 0, sourceSha: FULL_SHA }), /positive monotonic integer/);
});

test('planMarketplaceRelease emits dry-run plan with zeroPublish and candidate staging for stable builds', () => {
  const allowlist = loadOfficialAllowlist();
  const canaryPlan = planMarketplaceRelease({
    packages: ['@kb-labs/commit', '@kb-labs/adapters-fs'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    packageBaseVersions: {
      '@kb-labs/commit': '2.10.0',
      '@kb-labs/adapters-fs': '2.122.0',
    },
    buildId: '42',
    dryRun: true,
    allowlist,
  });
  assert.equal(canaryPlan.zeroPublish, true);
  assert.equal(canaryPlan.targetPublishChannel, 'canary');
  assert.equal(canaryPlan.signing.mode, 'server-side-ed25519');
  assert.equal(canaryPlan.signing.keyInWorkflow, false);
  assert.deepEqual(
    canaryPlan.packages.map((p) => [p.name, p.version, p.kind, p.publishChannel]),
    [
      ['@kb-labs/adapters-fs', '2.122.0-canary.42.ga1b2c3d', 'adapter', 'canary'],
      ['@kb-labs/commit', '2.10.0-canary.42.ga1b2c3d', 'plugin', 'canary'],
    ],
  );

  const stablePlan = planMarketplaceRelease({
    packages: ['@kb-labs/commit'],
    channel: 'stable',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    versions: { '@kb-labs/commit': '2.10.0' },
    dryRun: false,
    allowlist,
  });
  assert.equal(stablePlan.zeroPublish, false);
  assert.equal(stablePlan.channel, 'stable');
  assert.equal(stablePlan.targetPublishChannel, 'candidate');

  assert.throws(
    () => planMarketplaceRelease({
      packages: ['@kb-labs/commit', '@kb-labs/adapters-fs'],
      channel: 'stable',
      operation: 'build-publish',
      sourceSha: FULL_SHA,
      allowlist,
    }),
    /Explicit version is required/,
  );

  const stableBatchPlan = planMarketplaceRelease({
    packages: ['@kb-labs/commit', '@kb-labs/adapters-fs'],
    channel: 'stable',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    versions: {
      '@kb-labs/commit': '2.123.0',
      '@kb-labs/adapters-fs': '2.123.0',
    },
    allowlist,
  });
  assert.equal(stableBatchPlan.packages.length, 2);
  assert.deepEqual(
    stableBatchPlan.packages.map((p) => [p.name, p.version]),
    [['@kb-labs/adapters-fs', '2.123.0'], ['@kb-labs/commit', '2.123.0']],
  );

  assert.throws(() => planMarketplaceRelease({
    packages: ['@kb-labs/commit'],
    channel: 'stable',
    operation: 'promote',
    versions: { '@kb-labs/commit': '2.10.0-canary.42.ga1b2c3d' },
    allowlist,
  }), /Prerelease version .* cannot target or be promoted to the stable channel/);
});

test('buildAttestationManifest enforces sha256-<base64> SRI matching Registry signing', () => {
  const bytes = Buffer.from('immutable tarball bytes');
  const sha256 = computeSha256Hex(bytes);
  const integrity = computeSha256Sri(bytes);
  assert.match(integrity, /^sha256-/);
  assert.equal(verifySha256Sri(bytes, integrity), true);
  assert.equal(verifySha256Sri(Buffer.from('tampered'), integrity), false);

  const manifest = buildAttestationManifest({
    releaseId: 'rel-1',
    operation: 'build-publish',
    channel: 'candidate',
    sourceSha: FULL_SHA,
    runId: '999',
    registryUrl: 'https://registry.example.test',
    packages: [{
      name: '@kb-labs/commit',
      identity: '@kb-labs/commit',
      kind: 'plugin',
      version: '2.10.0',
      tarball: '/tmp/dir/commit-2.10.0.tgz',
      sha256,
      integrity,
    }],
  });
  assert.equal(manifest.packages[0].tarball, 'commit-2.10.0.tgz');
  assert.equal(manifest.packages[0].integrity, integrity);
  assert.equal(manifest.signing.keyInWorkflow, false);

  const sha512Integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  assert.throws(() => buildAttestationManifest({
    releaseId: 'rel-1',
    operation: 'build-publish',
    channel: 'candidate',
    sourceSha: FULL_SHA,
    runId: '999',
    packages: [{
      name: '@kb-labs/commit',
      identity: '@kb-labs/commit',
      kind: 'plugin',
      version: '2.10.0',
      tarball: 'commit-2.10.0.tgz',
      sha256,
      integrity: sha512Integrity,
    }],
  }), /must use sha256-<base64> SRI/);
});

test('publishPackageToRegistry handles idempotent retry, conflict rejection, and server-side signature check', async () => {
  const bytes = Buffer.from('tarball-content');
  const integrity = computeSha256Sri(bytes);
  const calls = [];

  // 1) Normal publish returns trusted + signature
  const published = await publishPackageToRegistry({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-short-lived',
    tarballBytes: bytes,
    meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
    primaryKind: 'plugin',
    channel: 'candidate',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method, headers: init.headers });
      if (init.method === 'GET') {
        return new Response(JSON.stringify({ status: 'not_found' }), { status: 200 });
      }
      assert.equal(url, 'https://registry.example.test/api/v1/packages/publish');
      assert.equal(init.headers['x-author-handle'], 'kb-labs');
      assert.equal(init.headers.authorization, 'Bearer tok-short-lived');
      const metaField = JSON.parse(init.body.get('meta'));
      assert.equal(metaField.channel, 'candidate');
      assert.equal(metaField.primaryKind, 'plugin');
      return new Response(JSON.stringify({
        handle: 'kb-labs',
        name: 'commit',
        version: '2.10.0',
        channel: 'candidate',
        visibility: 'public',
        trust: 'trusted',
        signature: { keyId: 'official-1', algorithm: 'ed25519', signature: 'sig-b64' },
      }), { status: 201 });
    },
  });
  assert.equal(published.status, 'published');
  assert.equal(published.integrity, integrity);
  assert.equal(published.trust, 'trusted');

  // 2) Identical bytes already published -> idempotent no-op without POST
  const idempotent = await publishPackageToRegistry({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-short-lived',
    tarballBytes: bytes,
    meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
    primaryKind: 'plugin',
    channel: 'candidate',
    fetchImpl: async (_url, init = {}) => {
      assert.equal(init.method, 'GET');
      return new Response(JSON.stringify({
        status: 'found',
        package: { id: '@kb-labs/commit', version: '2.10.0', integrity, trust: 'trusted' },
      }), { status: 200 });
    },
  });
  assert.equal(idempotent.status, 'already-published');

  // 3) Conflicting bytes for existing version -> permanent error before POST
  await assert.rejects(() => publishPackageToRegistry({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-short-lived',
    tarballBytes: bytes,
    meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
    primaryKind: 'plugin',
    channel: 'candidate',
    fetchImpl: async (_url, init = {}) => {
      assert.equal(init.method, 'GET');
      return new Response(JSON.stringify({
        status: 'found',
        package: { id: '@kb-labs/commit', version: '2.10.0', integrity: computeSha256Sri(Buffer.from('different')) },
      }), { status: 200 });
    },
  }), (err) => err.code === 'VERSION_CONFLICT');

  // 4) Official release without server-side signature fails closed
  await assert.rejects(() => publishPackageToRegistry({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-short-lived',
    tarballBytes: bytes,
    meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
    primaryKind: 'plugin',
    channel: 'candidate',
    fetchImpl: async (_url, init = {}) => {
      if (init.method === 'GET') return new Response(JSON.stringify({ status: 'not_found' }), { status: 200 });
      return new Response(JSON.stringify({
        handle: 'kb-labs',
        name: 'commit',
        version: '2.10.0',
        trust: 'untrusted',
      }), { status: 201 });
    },
  }), (err) => err.code === 'OFFICIAL_SIGNATURE_MISSING');
});

test('promotePackageChannel and rollbackPackageChannel use PR #1007 channel endpoints and expectedRevision', async () => {
  // Reject prerelease -> stable client-side
  await assert.rejects(() => promotePackageChannel({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok',
    name: 'commit',
    channel: 'stable',
    version: '2.10.0-canary.1.ga1b2c3d',
    expectedRevision: 1,
    fetchImpl: async () => { throw new Error('should not be called'); },
  }), (err) => err.code === 'INVALID_CHANNEL');

  const promoted = await promotePackageChannel({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok',
    name: 'commit',
    channel: 'stable',
    version: '2.10.0',
    expectedRevision: 3,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://registry.example.test/api/v1/packages/kb-labs/commit/channels/stable/promote');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.authorization, 'Bearer tok');
      assert.deepEqual(JSON.parse(init.body), { version: '2.10.0', expectedRevision: 3 });
      return new Response(JSON.stringify({
        handle: 'kb-labs',
        name: 'commit',
        channel: 'stable',
        version: '2.10.0',
        revision: 4,
        previousVersion: '2.9.0',
      }), { status: 200 });
    },
  });
  assert.equal(promoted.revision, 4);
  assert.equal(promoted.previousVersion, '2.9.0');

  // Stale expectedRevision surfaces CHANNEL_REVISION_CONFLICT
  await assert.rejects(() => promotePackageChannel({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok',
    name: 'commit',
    channel: 'stable',
    version: '2.10.0',
    expectedRevision: 2,
    fetchImpl: async () => new Response(JSON.stringify({
      code: 'CHANNEL_REVISION_CONFLICT',
      message: 'expected 2, actual 4',
    }), { status: 409 }),
  }), (err) => err.code === 'CHANNEL_REVISION_CONFLICT' && err.statusCode === 409);

  // Rollback reads current channel revision then promotes previous version
  const rolled = await rollbackPackageChannel({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok',
    name: 'commit',
    channel: 'stable',
    targetVersion: '2.9.0',
    fetchImpl: async (url, init) => {
      if (init.method === 'GET') {
        assert.equal(url, 'https://registry.example.test/api/v1/packages/kb-labs/commit/channels');
        return new Response(JSON.stringify({
          stable: { channel: 'stable', version: '2.10.0', revision: 4 },
        }), { status: 200 });
      }
      assert.deepEqual(JSON.parse(init.body), { version: '2.9.0', expectedRevision: 4 });
      return new Response(JSON.stringify({
        handle: 'kb-labs',
        name: 'commit',
        channel: 'stable',
        version: '2.9.0',
        revision: 5,
        previousVersion: '2.10.0',
      }), { status: 200 });
    },
  });
  assert.equal(rolled.operation, 'rollback');
  assert.equal(rolled.rolledBackTo, '2.9.0');
  assert.equal(rolled.revision, 5);
});

test('checkUnchangedDefaults enforces zero-publish invariant when defaults are identical', () => {
  const pin = {
    id: 'fs-storage',
    package: '@kb-labs/adapters-fs',
    version: '2.122.0',
    sha256: 'a'.repeat(64),
    integrity: 'sha256-abc=',
    source: { kind: 'registry', url: 'https://registry.example.test' },
  };
  const same = checkUnchangedDefaults({ previousDefaults: [pin], nextDefaults: [{ ...pin }] });
  assert.equal(same.unchanged, true);
  assert.equal(same.publishCount, 0);
  assert.equal(same.zeroPublishSatisfied, true);
  assert.deepEqual(same.changedPackages, []);

  const changed = checkUnchangedDefaults({
    previousDefaults: [pin],
    nextDefaults: [{ ...pin, version: '2.123.0', sha256: 'b'.repeat(64) }],
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.publishCount, 1);
  assert.equal(changed.zeroPublishSatisfied, false);
  assert.deepEqual(changed.changedPackages, ['@kb-labs/adapters-fs']);
});

test('selectChangedMarketplacePackages compares pre-injection fingerprints, propagates deps, and skips empty batch with zeroPublish', () => {
  const allowlist = loadOfficialAllowlist();
  const baseInputs = {
    packageFiles: { 'dist/index.js': 'sha256-aaa' },
    manifest: { name: '@kb-labs/adapters-fs', version: '2.122.0', main: './dist/index.js' },
    dependencyClosure: { '@kb-labs/core-platform': '1.0.0' },
    packagingConfig: { files: ['dist'] },
    lockfileResolutions: { foo: '1.2.3' },
  };
  const fpBefore = computePackageInputFingerprint(baseInputs);
  // Train-injected version bump alone must NOT alter the pre-injection fingerprint.
  const fpAfterVersionInjection = computePackageInputFingerprint({
    ...baseInputs,
    manifest: { ...baseInputs.manifest, version: '2.122.0-canary.99.ga1b2c3d' },
  });
  assert.equal(fpBefore, fpAfterVersionInjection);

  const commitFp = computePackageInputFingerprint({
    packageFiles: { 'dist/index.js': 'sha256-commit' },
    manifest: { name: '@kb-labs/commit', version: '2.10.0' },
  });
  const opsFp = computePackageInputFingerprint({
    packageFiles: { 'dist/index.js': 'sha256-ops' },
    manifest: { name: '@kb-labs/ops', version: '2.10.0' },
  });

  // 1) All unchanged -> empty selection with zeroPublish: true
  const noneChanged = selectChangedMarketplacePackages({
    packages: ['@kb-labs/adapters-fs', '@kb-labs/commit', '@kb-labs/ops'],
    previousFingerprints: {
      '@kb-labs/adapters-fs': fpBefore,
      '@kb-labs/commit': commitFp,
      '@kb-labs/ops': opsFp,
    },
    currentFingerprints: {
      '@kb-labs/adapters-fs': fpAfterVersionInjection,
      '@kb-labs/commit': commitFp,
      '@kb-labs/ops': opsFp,
    },
    allowlist,
  });
  assert.equal(noneChanged.zeroPublish, true);
  assert.equal(noneChanged.publishCount, 0);
  assert.deepEqual(noneChanged.selectedPackages, []);
  assert.deepEqual(noneChanged.reusedPackages, ['@kb-labs/adapters-fs', '@kb-labs/commit', '@kb-labs/ops']);

  const emptyPlan = planMarketplaceRelease({
    packages: noneChanged.selectedPackages,
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowEmpty: true,
    allowlist,
  });
  assert.equal(emptyPlan.zeroPublish, true);
  assert.equal(emptyPlan.selectedCount, 0);
  assert.deepEqual(emptyPlan.packages, []);

  // 2) Changed dependency propagates to dependent Marketplace package while unrelated package is reused
  const fsChangedFp = computePackageInputFingerprint({
    ...baseInputs,
    packageFiles: { 'dist/index.js': 'sha256-changed' },
  });
  const depChanged = selectChangedMarketplacePackages({
    packages: ['@kb-labs/adapters-fs', '@kb-labs/commit', '@kb-labs/ops'],
    previousFingerprints: {
      '@kb-labs/adapters-fs': fpBefore,
      '@kb-labs/commit': commitFp,
      '@kb-labs/ops': opsFp,
    },
    currentFingerprints: {
      '@kb-labs/adapters-fs': fsChangedFp,
      '@kb-labs/commit': commitFp,
      '@kb-labs/ops': opsFp,
    },
    dependencyGraph: {
      '@kb-labs/commit': ['@kb-labs/adapters-fs'],
    },
    allowlist,
  });
  assert.equal(depChanged.zeroPublish, false);
  assert.deepEqual(depChanged.selectedPackages, ['@kb-labs/adapters-fs', '@kb-labs/commit']);
  assert.deepEqual(depChanged.reusedPackages, ['@kb-labs/ops']);
  assert.equal(depChanged.reasons['@kb-labs/adapters-fs'], 'input-changed');
  assert.equal(depChanged.reasons['@kb-labs/commit'], 'dependency-changed');
});

test('whole-batch preflight aborts before first POST on version conflict and reuses identical digests', async () => {
  const bytesA = Buffer.from('pkg-a-bytes');
  const bytesB = Buffer.from('pkg-b-bytes');
  const integrityA = computeSha256Sri(bytesA);
  const integrityB = computeSha256Sri(bytesB);

  // 1) Package A is brand new, Package B conflicts -> ZERO POST requests allowed!
  const conflictCalls = [];
  await assert.rejects(() => publishMarketplaceBatch({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-batch',
    channel: 'candidate',
    packages: [
      {
        tarballBytes: bytesA,
        meta: { name: 'adapters-fs', version: '2.123.0', identity: '@kb-labs/adapters-fs' },
        primaryKind: 'adapter',
      },
      {
        tarballBytes: bytesB,
        meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
        primaryKind: 'plugin',
      },
    ],
    fetchImpl: async (url, init = {}) => {
      conflictCalls.push({ url, method: init.method });
      if (init.method === 'POST') {
        throw new Error('POST must not be called when any package in the batch conflicts');
      }
      if (url.includes('adapters-fs')) {
        return new Response(JSON.stringify({ status: 'not_found' }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: 'found',
        package: { id: '@kb-labs/commit', version: '2.10.0', integrity: computeSha256Sri(Buffer.from('different')) },
      }), { status: 200 });
    },
  }), (err) => err.code === 'VERSION_CONFLICT' && Array.isArray(err.conflicts) && err.conflicts.length === 1);
  assert.equal(conflictCalls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(conflictCalls.filter((c) => c.method === 'GET').length, 2);

  // 2) Package A is new, Package B already exists with identical digest -> POST only for A, reuse B
  const mixedCalls = [];
  const outcome = await publishMarketplaceBatch({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-batch',
    channel: 'candidate',
    packages: [
      {
        tarballBytes: bytesA,
        meta: { name: 'adapters-fs', version: '2.123.0', identity: '@kb-labs/adapters-fs' },
        primaryKind: 'adapter',
      },
      {
        tarballBytes: bytesB,
        meta: { name: 'commit', version: '2.10.0', identity: '@kb-labs/commit' },
        primaryKind: 'plugin',
      },
    ],
    fetchImpl: async (url, init = {}) => {
      mixedCalls.push({ url, method: init.method });
      if (init.method === 'GET') {
        if (url.includes('adapters-fs')) {
          return new Response(JSON.stringify({ status: 'not_found' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          status: 'found',
          package: { id: '@kb-labs/commit', version: '2.10.0', integrity: integrityB, trust: 'trusted' },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        handle: 'kb-labs',
        name: 'adapters-fs',
        version: '2.123.0',
        trust: 'trusted',
        signature: { keyId: 'official-1', algorithm: 'ed25519', signature: 'sig-b64' },
      }), { status: 201 });
    },
  });
  assert.equal(outcome.publishedCount, 1);
  assert.equal(outcome.reusedCount, 1);
  assert.equal(outcome.zeroPublish, false);
  assert.equal(mixedCalls.filter((c) => c.method === 'POST').length, 1);
  assert.ok(outcome.results.some((r) => r.status === 'already-published' && r.identity === '@kb-labs/commit'));
  assert.ok(outcome.results.some((r) => r.status === 'published' && r.identity === '@kb-labs/adapters-fs' && r.integrity === integrityA));

  // 3) Empty batch succeeds with zeroPublish: true and zero network calls
  const emptyOutcome = await publishMarketplaceBatch({
    registryUrl: 'https://registry.example.test',
    authToken: 'tok-batch',
    channel: 'candidate',
    packages: [],
    fetchImpl: async () => { throw new Error('must not issue network calls for empty batch'); },
  });
  assert.deepEqual(emptyOutcome, { zeroPublish: true, publishedCount: 0, reusedCount: 0, results: [] });

  // 4) preflightMarketplaceBatch rejects local SRI mismatch before any HTTP request
  await assert.rejects(() => preflightMarketplaceBatch({
    registryUrl: 'https://registry.example.test',
    packages: [{
      tarballBytes: bytesA,
      integrity: integrityB,
      meta: { name: 'adapters-fs', version: '2.123.0', identity: '@kb-labs/adapters-fs' },
    }],
    fetchImpl: async () => { throw new Error('must not issue HTTP request on SRI mismatch'); },
  }), (err) => err.code === 'SRI_MISMATCH');
});

test('verifyPackedTarballIdentity rejects name or version mismatches against planned identity', () => {
  const verified = verifyPackedTarballIdentity({
    expectedName: '@kb-labs/commit',
    expectedVersion: '2.10.0',
    packedManifest: { name: '@kb-labs/commit', version: '2.10.0' },
  });
  assert.deepEqual(verified, { name: '@kb-labs/commit', version: '2.10.0' });

  assert.throws(() => verifyPackedTarballIdentity({
    expectedName: '@kb-labs/commit',
    expectedVersion: '2.10.0',
    packedManifest: { name: '@kb-labs/commit', version: '2.9.9' },
  }), (err) => err.code === 'PACKED_IDENTITY_MISMATCH');

  assert.throws(() => verifyPackedTarballIdentity({
    expectedName: '@kb-labs/commit',
    expectedVersion: '2.10.0',
    packedManifest: { name: '@kb-labs/ops', version: '2.10.0' },
  }), (err) => err.code === 'PACKED_IDENTITY_MISMATCH');
});

test('stampManifestVersionText preserves indentation, CRLF, and trailing newline handling', () => {
  const lf = '{\n  "name": "@kb-labs/ops",\n  "version": "2.121.0",\n  "sideEffects": ["**/*.css"]\n}\n';
  const stampedLf = stampManifestVersionText(lf, '2.121.0-canary.1.gf2a604e', { expectedName: '@kb-labs/ops' });
  assert.equal(JSON.parse(stampedLf).version, '2.121.0-canary.1.gf2a604e');
  assert.equal(stampedLf.endsWith('\n'), true);
  assert.equal(stampedLf.includes('\r\n'), false);
  assert.match(stampedLf, /^\{\n  "name": "@kb-labs\/ops"/);

  const crlfNoTail = '{\r\n\t"name": "@kb-labs/ops",\r\n\t"version": "2.121.0"\r\n}';
  const stampedCrlf = stampManifestVersionText(crlfNoTail, '2.121.0-canary.2.gf2a604e');
  assert.equal(JSON.parse(stampedCrlf).version, '2.121.0-canary.2.gf2a604e');
  assert.equal(stampedCrlf.includes('\r\n'), true);
  assert.equal(stampedCrlf.endsWith('\n'), false);
  assert.match(stampedCrlf, /^\{\r\n\t"name": "@kb-labs\/ops"/);

  assert.throws(
    () => stampManifestVersionText(lf, 'not-semver'),
    /Invalid SemVer version/,
  );
  assert.throws(
    () => stampManifestVersionText(lf, '2.121.0-canary.1.gf2a604e', { expectedName: '@kb-labs/other' }),
    /Package manifest name mismatch/,
  );
});

// case: S-268.16
test('packed Marketplace manifests reject platform runtime dependencies and accept peers', () => {
  const identity = { expectedName: '@kb-labs/agents', expectedVersion: '2.124.0' };
  const manifest = { name: identity.expectedName, version: identity.expectedVersion };
  for (const field of ['dependencies', 'optionalDependencies']) {
    assert.throws(() => verifyPackedTarballIdentity({
      ...identity,
      packedManifest: { ...manifest, [field]: { '@kb-labs/sdk': '2.124.0' } },
    }), /platform runtime dependency.*@kb-labs\/sdk/);
  }
  assert.deepEqual(verifyPackedTarballIdentity({
    ...identity,
    packedManifest: { ...manifest, peerDependencies: { '@kb-labs/sdk': '2.124.0' } },
  }), { name: identity.expectedName, version: identity.expectedVersion });
});

test('packMarketplacePackageWithStampedVersion stamps tarball version and always restores original package.json bytes', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'kb-mp-pack-stamp-'));
  try {
    const pkgDir = join(tempRoot, 'plugins', 'ops');
    const artifactsDir = join(tempRoot, 'artifacts');
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(artifactsDir, { recursive: true });

    // Intentionally keep inline array formatting to verify byte-for-byte restoration.
    const originalRaw = '{\n  "name": "@kb-labs/ops",\n  "version": "2.121.0",\n  "sideEffects": ["**/*.css"]\n}\n';
    const pkgJsonPath = join(pkgDir, 'package.json');
    writeFileSync(pkgJsonPath, originalRaw, 'utf8');

    const plannedVersion = '2.121.0-canary.1.gf2a604e';
    const commands = [];

    const packed = packMarketplacePackageWithStampedVersion({
      name: '@kb-labs/ops',
      version: plannedVersion,
      artifactsDir,
      cwd: tempRoot,
      execFileSyncImpl: (cmd, args, opts) => {
        commands.push({ cmd, args, cwd: opts?.cwd });
        if (cmd === 'pnpm' && args[0] === '--filter') {
          assert.deepEqual(args, ['--filter', '@kb-labs/ops', 'list', '--depth', '-1', '--json']);
          return JSON.stringify([{ name: '@kb-labs/ops', version: '2.121.0', path: pkgDir }]);
        }
        if (cmd === 'pnpm' && args[0] === 'pack') {
          assert.equal(opts?.cwd, pkgDir);
          assert.deepEqual(args, ['pack', '--pack-destination', artifactsDir]);
          // While packing runs, package.json on disk carries the stamped planned version.
          const duringPack = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
          assert.equal(duringPack.version, plannedVersion);
          const stageDir = join(tempRoot, 'stage');
          const stagePkgDir = join(stageDir, 'package');
          mkdirSync(stagePkgDir, { recursive: true });
          writeFileSync(join(stagePkgDir, 'package.json'), readFileSync(pkgJsonPath));
          const tarballPath = join(artifactsDir, `kb-labs-ops-${plannedVersion}.tgz`);
          execFileSync('tar', ['-czf', tarballPath, '-C', stageDir, 'package']);
          return `${tarballPath}\n`;
        }
        return execFileSync(cmd, args, opts);
      },
    });

    assert.equal(packed.name, '@kb-labs/ops');
    assert.equal(packed.identity, '@kb-labs/ops');
    assert.equal(packed.version, plannedVersion);
    assert.equal(packed.tarball, `kb-labs-ops-${plannedVersion}.tgz`);
    assert.match(packed.sha256, /^[a-f0-9]{64}$/);
    assert.match(packed.integrity, /^sha256-/);
    assert.equal(readFileSync(pkgJsonPath, 'utf8'), originalRaw);
    assert.equal(commands.filter((c) => c.cmd === 'pnpm' && c.args[0] === 'pack').length, 1);

    // Failure path: original package.json bytes must still be restored byte-for-byte.
    assert.throws(() => packMarketplacePackageWithStampedVersion({
      name: '@kb-labs/ops',
      version: plannedVersion,
      packageDir: pkgDir,
      artifactsDir,
      execFileSyncImpl: (cmd, args) => {
        if (cmd === 'pnpm' && args[0] === 'pack') {
          assert.equal(JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version, plannedVersion);
          throw new Error('simulated pnpm pack failure');
        }
        return execFileSync(cmd, args);
      },
    }), /simulated pnpm pack failure/);
    assert.equal(readFileSync(pkgJsonPath, 'utf8'), originalRaw);

    // Direct helper failure path and workspace resolution error check.
    assert.throws(() => withStampedPackageVersion(
      { packageDir: pkgDir, expectedName: '@kb-labs/ops', version: plannedVersion },
      () => {
        assert.equal(JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version, plannedVersion);
        throw new Error('boom');
      },
    ), /boom/);
    assert.equal(readFileSync(pkgJsonPath, 'utf8'), originalRaw);

    assert.throws(() => resolveWorkspacePackageDir('@kb-labs/ops', {
      execFileSyncImpl: () => JSON.stringify([]),
    }), /Could not resolve workspace directory/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
