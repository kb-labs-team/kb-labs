import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildAttestationManifest,
  checkUnchangedDefaults,
  computeSha256Hex,
  computeSha256Sri,
  generateCanaryVersion,
  loadOfficialAllowlist,
  planMarketplaceRelease,
  promotePackageChannel,
  publishPackageToRegistry,
  rollbackPackageChannel,
  validateReleaseSelection,
  verifySha256Sri,
} from '../marketplace-package-release.mjs';

const FULL_SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0';

test('loadOfficialAllowlist loads configured adapters, eight official plugins, and excluded plugins', () => {
  const allowlist = loadOfficialAllowlist();
  assert.ok(allowlist.adapters.has('@kb-labs/adapters-fs'));
  assert.ok(allowlist.plugins.has('@kb-labs/commit'));
  assert.equal(allowlist.plugins.size, 8);
  assert.ok(allowlist.excludedPlugins.has('@kb-labs/quality'));
  assert.ok(allowlist.excludedPlugins.has('@kb-labs/steward'));
  assert.ok(allowlist.defaultAdapters.has('@kb-labs/adapters-fs'));
});

test('validateReleaseSelection accepts allowlisted official packages and rejects excluded/unauthorized/fixtures', () => {
  const allowlist = loadOfficialAllowlist();
  const ok = validateReleaseSelection({
    packages: ['@kb-labs/commit', '@kb-labs/adapters-fs'],
    channel: 'canary',
    operation: 'build-publish',
    sourceSha: FULL_SHA,
    allowlist,
  });
  assert.deepEqual(ok.packages, ['@kb-labs/commit', '@kb-labs/adapters-fs']);

  assert.throws(() => validateReleaseSelection({
    packages: ['@kb-labs/quality'],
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
