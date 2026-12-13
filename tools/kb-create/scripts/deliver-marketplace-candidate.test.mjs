import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMarketplaceReleaseManifest } from './marketplace-release-artifact.mjs';
import { deliverMarketplaceCandidate, marketplacePromotionArtifacts, verifyMarketplaceCandidateRegistry } from './deliver-marketplace-candidate.mjs';

const candidate = { id: 'candidate-abc', commitSha: 'a'.repeat(40), runId: '123456789', platformVersion: '2.0.0' };
const packageName = '@kb-labs/adapters-fs';

async function fixture(t, { adapterSDKRange = '2.0.0', includeMarketplaceDependency = false, marketplaceDependencyRange = '^1.0.0', includeMarketplacePlugin = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kb-marketplace-delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map();
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const metadataMatch = /^\/(.+)\/(\d+\.\d+\.\d+)$/.exec(path);
    if (metadataMatch) {
      const key = `${metadataMatch[1]}@${metadataMatch[2]}`;
      const bytes = files.get(key);
      if (!bytes) { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: metadataMatch[1], version: metadataMatch[2], dist: { tarball: `${registry}/files/${encodeURIComponent(key)}` },
      }));
      return;
    }
    const key = decodeURIComponent(path.replace(/^\/files\//, ''));
    const bytes = files.get(key);
    if (!bytes) { response.writeHead(404).end(); return; }
    response.writeHead(200).end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const registry = `http://127.0.0.1:${address.port}`;
  const artifactsDir = join(root, 'artifacts');
  const packageRoot = join(root, 'package');
  const sdkRoot = join(root, 'sdk-package');
  const coreRoot = join(root, 'core-package');
  const marketplaceDependencyRoot = join(root, 'marketplace-dependency');
  const marketplaceTransitiveRoot = join(root, 'marketplace-transitive');
  const pluginRoot = join(root, 'plugin-package');
  const platformArtifactsDir = join(root, 'platform-npm');
  mkdirSync(join(packageRoot, 'dist'), { recursive: true });
  mkdirSync(join(sdkRoot, 'package', 'dist'), { recursive: true });
  mkdirSync(join(coreRoot, 'package', 'dist'), { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(platformArtifactsDir, { recursive: true });
  writeFileSync(join(sdkRoot, 'package', 'package.json'), JSON.stringify({ name: '@kb-labs/sdk', version: '2.0.0', dependencies: { '@kb-labs/core-types': '3.0.0' } }));
  writeFileSync(join(sdkRoot, 'package', 'dist', 'index.js'), 'export const sdk = true;');
  writeFileSync(join(coreRoot, 'package', 'package.json'), JSON.stringify({ name: '@kb-labs/core-types', version: '3.0.0' }));
  writeFileSync(join(coreRoot, 'package', 'dist', 'index.js'), 'export const core = true;');
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: packageName,
    version: '1.2.3',
    dependencies: {
      '@kb-labs/sdk': adapterSDKRange,
      ...(includeMarketplaceDependency ? { '@kb-labs/shared-runtime': marketplaceDependencyRange } : {}),
    },
  }));
  writeFileSync(join(packageRoot, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.adapter/1', id: 'fs-storage', version: '1.2.3', implements: 'IStorage', defaultFor: { storage: [] },
  }));
  const tarball = 'adapters-fs-1.2.3.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, tarball), '-C', root, 'package']);
  const sdkTarball = 'sdk-2.0.0.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, sdkTarball), '-C', sdkRoot, 'package']);
  const coreTarball = 'core-types-3.0.0.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, coreTarball), '-C', coreRoot, 'package']);
  if (includeMarketplacePlugin) {
    mkdirSync(join(pluginRoot, 'package', 'dist'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package', 'package.json'), JSON.stringify({
      name: '@kb-labs/commit', version: '2.120.1',
      ...(includeMarketplaceDependency ? { dependencies: { '@kb-labs/shared-runtime': '^1.0.0' } } : {}),
    }));
    writeFileSync(join(pluginRoot, 'package', 'dist', 'manifest.json'), JSON.stringify({ schema: 'kb.plugin/3', id: 'commit' }));
  }
  if (includeMarketplaceDependency) {
    mkdirSync(join(marketplaceDependencyRoot, 'package', 'dist'), { recursive: true });
    writeFileSync(join(marketplaceDependencyRoot, 'package', 'package.json'), JSON.stringify({
      name: '@kb-labs/shared-runtime', version: '1.2.0',
      dependencies: { '@kb-labs/shared-transitive': '^1.0.0' },
    }));
    writeFileSync(join(marketplaceDependencyRoot, 'package', 'dist', 'index.js'), 'export const shared = true;');
    mkdirSync(join(marketplaceTransitiveRoot, 'package'), { recursive: true });
    writeFileSync(join(marketplaceTransitiveRoot, 'package', 'package.json'), JSON.stringify({ name: '@kb-labs/shared-transitive', version: '1.0.3' }));
  }
  const pluginTarball = 'commit-2.120.1.tgz';
  if (includeMarketplacePlugin) execFileSync('tar', ['-czf', join(artifactsDir, pluginTarball), '-C', pluginRoot, 'package']);
  const marketplaceDependencyTarball = 'shared-runtime-1.2.0.tgz';
  const marketplaceTransitiveTarball = 'shared-transitive-1.0.3.tgz';
  if (includeMarketplaceDependency) {
    execFileSync('tar', ['-czf', join(artifactsDir, marketplaceDependencyTarball), '-C', marketplaceDependencyRoot, 'package']);
    execFileSync('tar', ['-czf', join(artifactsDir, marketplaceTransitiveTarball), '-C', marketplaceTransitiveRoot, 'package']);
  }
  const bytes = readFileSync(join(artifactsDir, tarball));
  const sdkBytes = readFileSync(join(artifactsDir, sdkTarball));
  const coreBytes = readFileSync(join(artifactsDir, coreTarball));
  const stageManifest = [{
    name: packageName, version: '1.2.3', tarball,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }, {
    name: '@kb-labs/sdk', version: '2.0.0', tarball: sdkTarball,
    sha256: createHash('sha256').update(sdkBytes).digest('hex'),
  }, {
    name: '@kb-labs/core-types', version: '3.0.0', tarball: coreTarball,
    sha256: createHash('sha256').update(coreBytes).digest('hex'),
  }];
  if (includeMarketplacePlugin) {
    const pluginBytes = readFileSync(join(artifactsDir, pluginTarball));
    stageManifest.push({ name: '@kb-labs/commit', version: '2.120.1', tarball: pluginTarball,
      sha256: createHash('sha256').update(pluginBytes).digest('hex') });
  }
  if (includeMarketplaceDependency) {
    const dependencyBytes = readFileSync(join(artifactsDir, marketplaceDependencyTarball));
    stageManifest.push({ name: '@kb-labs/shared-runtime', version: '1.2.0', tarball: marketplaceDependencyTarball,
      sha256: createHash('sha256').update(dependencyBytes).digest('hex') });
    const transitiveBytes = readFileSync(join(artifactsDir, marketplaceTransitiveTarball));
    stageManifest.push({ name: '@kb-labs/shared-transitive', version: '1.0.3', tarball: marketplaceTransitiveTarball,
      sha256: createHash('sha256').update(transitiveBytes).digest('hex') });
  }
  writeFileSync(join(artifactsDir, 'manifest.json'), JSON.stringify(stageManifest));
  const platformTarball = 'sdk-2.0.0.tgz';
  writeFileSync(join(platformArtifactsDir, platformTarball), sdkBytes);
  writeFileSync(join(platformArtifactsDir, coreTarball), coreBytes);
  writeFileSync(join(platformArtifactsDir, 'manifest.json'), JSON.stringify([{
    name: '@kb-labs/sdk', version: '2.0.0', tarball: platformTarball,
    sha256: createHash('sha256').update(sdkBytes).digest('hex'),
  }, {
    name: '@kb-labs/core-types', version: '3.0.0', tarball: coreTarball,
    sha256: createHash('sha256').update(coreBytes).digest('hex'),
  }]));
  const releaseConfig = {
    marketplacePackages: [packageName],
    marketplacePlugins: includeMarketplacePlugin ? ['@kb-labs/commit'] : [],
    marketplaceSources: [{ kind: 'npm', url: registry }],
    adapters: { storage: packageName },
  };
  createMarketplaceReleaseManifest({ artifactsDir, config: releaseConfig, candidate,
    outputPath: join(artifactsDir, 'marketplace-release-manifest.json') });
  const publishCalls = [];
  return {
    root, artifactsDir, platformArtifactsDir, registry, releaseConfig, files, publishCalls,
    platformBytes: { '@kb-labs/sdk': sdkBytes, '@kb-labs/core-types': coreBytes },
    publishPackage: async input => {
      publishCalls.push(input);
      files.set(`${input.packageName}@${input.version}`, readFileSync(input.tarballPath));
    },
  };
}

test('publishes the verified candidate bytes and reads back the exact registry tarball', async t => {
  const f = await fixture(t);
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: 'http://127.0.0.1:4873',
    releaseConfig: f.releaseConfig,
    publishPackage: f.publishPackage,
  }), /does not match the selected release channel registry/);
  assert.equal(f.publishCalls.length, 0, 'origin mismatch is rejected before any registry request or publish');
  setPlatformRegistry(f);
  const result = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage,
    retryDelayMs: 0,
  });
  assert.equal(f.publishCalls.length, 1);
  assert.equal(f.publishCalls[0].tag, 'candidate-candidate-abc');
  assert.deepEqual(result.results, [{ package: packageName, version: '1.2.3', status: 'published' }]);
});

test('treats identical registry bytes as idempotent and rejects a different digest', async t => {
  const f = await fixture(t);
  setPlatformRegistry(f);
  const expected = readFileSync(join(f.artifactsDir, 'adapters-fs-1.2.3.tgz'));
  f.files.set(`${packageName}@1.2.3`, expected);
  const identical = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-a', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry,
    platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  });
  assert.deepEqual(identical.results, [{ package: packageName, version: '1.2.3', status: 'already-published' }]);
  assert.equal(f.publishCalls.length, 0);

  f.files.set(`${packageName}@1.2.3`, Buffer.from('different bytes'));
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-a', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry,
    platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  }), /registry bytes conflict with candidate/);
  assert.equal(f.publishCalls.length, 0, 'conflicting bytes are rejected before npm publish');
});

test('promotion includes adapter and all product plugin roots but excludes runtime helpers', () => {
  const pluginPackages = [
    '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/review', '@kb-labs/commit',
    '@kb-labs/release', '@kb-labs/quality', '@kb-labs/steward',
  ];
  const promoted = marketplacePromotionArtifacts({
    adapters: [{ package: '@kb-labs/adapters-fs', version: '2.7.0' }],
    plugins: pluginPackages.map((packageName, index) => ({ package: packageName, version: `1.0.${index}` })),
  }, [{ name: '@kb-labs/core-runtime', version: '2.0.0' }]);
  assert.deepEqual(promoted.map(row => row.name), [
    '@kb-labs/core-runtime', '@kb-labs/adapters-fs', ...pluginPackages,
  ]);
  assert.ok(!promoted.some(row => row.name === '@kb-labs/shared-runtime'), 'transitive runtime helpers are not root dist-tags');
  assert.throws(() => marketplacePromotionArtifacts({ plugins: [{ package: '@kb-labs/core-runtime', version: '1.0.0' }] }, [
    { name: '@kb-labs/core-runtime', version: '2.0.0' },
  ]), /also present in the platform candidate bundle/);
});

test('promotion verifies every staged adapter tarball against exact registry bytes', async t => {
  const f = await fixture(t, { includeMarketplaceDependency: true });
  const staged = readFileSync(join(f.artifactsDir, 'adapters-fs-1.2.3.tgz'));
  f.files.set(`${packageName}@1.2.3`, staged);
  f.files.set('@kb-labs/shared-runtime@1.2.0', readFileSync(join(f.artifactsDir, 'shared-runtime-1.2.0.tgz')));
  f.files.set('@kb-labs/shared-transitive@1.0.3', readFileSync(join(f.artifactsDir, 'shared-transitive-1.0.3.tgz')));
  setPlatformRegistry(f);
  const verified = await verifyMarketplaceCandidateRegistry({
    artifactsDir: f.artifactsDir,
    candidate,
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir,
    retryDelayMs: 0,
    maxAttempts: 1,
  });
  assert.deepEqual(verified.results, [
    { package: packageName, version: '1.2.3', status: 'verified' },
    { package: '@kb-labs/shared-runtime', version: '1.2.0', status: 'verified' },
    { package: '@kb-labs/shared-transitive', version: '1.0.3', status: 'verified' },
  ]);

  f.files.set(`${packageName}@1.2.3`, Buffer.from('different bytes'));
  await assert.rejects(verifyMarketplaceCandidateRegistry({
    artifactsDir: f.artifactsDir,
    candidate,
    releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir,
    retryDelayMs: 0,
    maxAttempts: 1,
  }), /registry bytes conflict with candidate/);
});

test('refuses Marketplace publication when the platform shared dependency is missing or has different bytes', async t => {
  const f = await fixture(t);
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-x', releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir, publishPackage: f.publishPackage,
    retryDelayMs: 0, maxAttempts: 1,
  }), /Marketplace runtime dependency is missing from target registry/);
  assert.equal(f.publishCalls.length, 0, 'adapter root is not published before its platform dependency is present');

  f.files.set('@kb-labs/core-types@3.0.0', f.platformBytes['@kb-labs/core-types']);
  f.files.set('@kb-labs/sdk@2.0.0', Buffer.from('wrong platform bytes'));
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-x', releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir, publishPackage: f.publishPackage,
    retryDelayMs: 0, maxAttempts: 1,
  }), /registry bytes conflict with candidate/);
  assert.equal(f.publishCalls.length, 0);
});

test('rejects a Marketplace runtime range that does not select the platform candidate dependency version', async t => {
  const f = await fixture(t, { adapterSDKRange: '^3.0.0' });
  setPlatformRegistry(f);
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-x', releaseConfig: f.releaseConfig,
    platformArtifactsDir: f.platformArtifactsDir, publishPackage: f.publishPackage,
    retryDelayMs: 0, maxAttempts: 1,
  }), /requires @kb-labs\/sdk@\^3\.0\.0, but candidate provides 2\.0\.0/);
  assert.equal(f.publishCalls.length, 0);
});

test('publishes Marketplace-owned runtime dependencies exactly and treats matching bytes as idempotent', async t => {
  const f = await fixture(t, { includeMarketplaceDependency: true });
  setPlatformRegistry(f);
  const dependencyTarball = join(f.artifactsDir, 'shared-runtime-1.2.0.tgz');
  const dependencyBytes = readFileSync(dependencyTarball);
  const first = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-owned', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry, platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  });
  assert.deepEqual(first.results, [
    { package: packageName, version: '1.2.3', status: 'published' },
    { package: '@kb-labs/shared-runtime', version: '1.2.0', status: 'published' },
    { package: '@kb-labs/shared-transitive', version: '1.0.3', status: 'published' },
  ]);
  assert.equal(f.publishCalls.length, 3);
  assert.deepEqual(f.files.get('@kb-labs/shared-runtime@1.2.0'), dependencyBytes);
  assert.deepEqual(f.files.get('@kb-labs/shared-transitive@1.0.3'), readFileSync(join(f.artifactsDir, 'shared-transitive-1.0.3.tgz')));

  const second = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-owned', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry, platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  });
  assert.ok(second.results.every(result => result.status === 'already-published'));
  assert.equal(f.publishCalls.length, 3, 'identical root and transitive runtime dependency bytes are idempotent');

  f.files.set('@kb-labs/shared-runtime@1.2.0', Buffer.from('wrong dependency bytes'));
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-owned', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry, platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  }), /registry bytes conflict with candidate/);
  assert.equal(f.publishCalls.length, 3, 'a version with different registry bytes is never republished');
});

test('preflights every package before publishing when a late package version conflicts', async t => {
  const f = await fixture(t, { includeMarketplacePlugin: true, includeMarketplaceDependency: true });
  setPlatformRegistry(f);
  f.files.set('@kb-labs/shared-transitive@1.0.3', Buffer.from('conflicting late package bytes'));
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    publishPackage: f.publishPackage,
    retryDelayMs: 0,
  }), /registry bytes conflict with candidate for @kb-labs\/shared-transitive/);
  assert.equal(f.publishCalls.length, 0, 'all known digest conflicts are found before the first package publish');
});

test('rechecks each version immediately before publish to catch registry races', async t => {
  const f = await fixture(t, { includeMarketplacePlugin: true });
  setPlatformRegistry(f);
  const publishPackage = async input => {
    await f.publishPackage(input);
    if (input.packageName === packageName) {
      f.files.set('@kb-labs/commit@2.120.1', Buffer.from('concurrent conflicting bytes'));
    }
  };
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    publishPackage,
    retryDelayMs: 0,
  }), /registry bytes conflict with candidate for @kb-labs\/commit/);
  assert.equal(f.publishCalls.length, 1, 'a registry race can interrupt per-package npm publishing after an earlier candidate package');
  assert.deepEqual(f.publishCalls.map(call => call.tag), ['candidate-candidate-abc'], 'only the candidate dist-tag is used');
});

test('delivers configured Marketplace plugin roots with their exact shared runtime closure', async t => {
  const f = await fixture(t, { includeMarketplacePlugin: true, includeMarketplaceDependency: true });
  setPlatformRegistry(f);
  const result = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    publishPackage: f.publishPackage,
  });
  assert.deepEqual(result.results.map(row => `${row.package}@${row.version}`), [
    '@kb-labs/commit@2.120.1', '@kb-labs/adapters-fs@1.2.3',
    '@kb-labs/shared-runtime@1.2.0', '@kb-labs/shared-transitive@1.0.3',
  ].sort());
  assert.ok(result.plugins.some(plugin => plugin.id === 'commit' && plugin.package === '@kb-labs/commit'));
  assert.equal(f.publishCalls.length, 4);
  for (const call of f.publishCalls) {
    const local = readFileSync(call.tarballPath);
    const registryBytes = f.files.get(`${call.packageName}@${call.version}`);
    assert.deepEqual(registryBytes, local, `${call.packageName} registry bytes equal the staged candidate`);
  }
});

test('candidate registry readback selects verified roots for the promotion plan', async t => {
  const f = await fixture(t, { includeMarketplacePlugin: true, includeMarketplaceDependency: true });
  setPlatformRegistry(f);
  const delivered = await deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    tag: 'candidate-candidate-abc',
    expectedRegistry: f.registry,
    releaseConfig: f.releaseConfig,
    publishPackage: f.publishPackage,
    retryDelayMs: 0,
    maxAttempts: 1,
  });
  assert.ok(delivered.results.every(row => row.status === 'published'));
  assert.ok(f.publishCalls.every(call => call.tag === 'candidate-candidate-abc'));

  const verified = await verifyMarketplaceCandidateRegistry({
    artifactsDir: f.artifactsDir,
    platformArtifactsDir: f.platformArtifactsDir,
    candidate,
    releaseConfig: f.releaseConfig,
    retryDelayMs: 0,
    maxAttempts: 1,
  });
  assert.deepEqual(verified.results.map(row => `${row.package}@${row.version}`).sort(),
    delivered.results.map(row => `${row.package}@${row.version}`).sort());

  const platformPackages = JSON.parse(readFileSync(join(f.platformArtifactsDir, 'manifest.json'), 'utf8'));
  const promoted = marketplacePromotionArtifacts(verified, platformPackages);
  assert.deepEqual(promoted.map(row => `${row.name}@${row.version}`), [
    '@kb-labs/sdk@2.0.0',
    '@kb-labs/core-types@3.0.0',
    '@kb-labs/adapters-fs@1.2.3',
    '@kb-labs/commit@2.120.1',
  ]);
  assert.ok(!promoted.some(row => row.name.startsWith('@kb-labs/shared-')),
    'verified transitive helpers are delivered but do not become root dist-tags');
});

test('rejects an extra Marketplace stage package outside the verified dependency projection', async t => {
  const f = await fixture(t, { includeMarketplaceDependency: true });
  const extraRoot = join(f.root, 'unrelated-package');
  mkdirSync(join(extraRoot, 'package'), { recursive: true });
  writeFileSync(join(extraRoot, 'package', 'package.json'), JSON.stringify({ name: '@kb-labs/unrelated', version: '1.0.0' }));
  const tarball = 'unrelated-1.0.0.tgz';
  execFileSync('tar', ['-czf', join(f.artifactsDir, tarball), '-C', extraRoot, 'package']);
  const extraBytes = readFileSync(join(f.artifactsDir, tarball));
  const stageManifestPath = join(f.artifactsDir, 'manifest.json');
  const stageManifest = JSON.parse(readFileSync(stageManifestPath, 'utf8'));
  stageManifest.push({ name: '@kb-labs/unrelated', version: '1.0.0', tarball, sha256: createHash('sha256').update(extraBytes).digest('hex') });
  const stageManifestBytes = Buffer.from(JSON.stringify(stageManifest));
  writeFileSync(stageManifestPath, stageManifestBytes);
  const releaseManifestPath = join(f.artifactsDir, 'marketplace-release-manifest.json');
  const releaseManifest = JSON.parse(readFileSync(releaseManifestPath, 'utf8'));
  releaseManifest.stage.manifestSha256 = createHash('sha256').update(stageManifestBytes).digest('hex');
  releaseManifest.stage.packages.push({ package: '@kb-labs/unrelated', version: '1.0.0', sha256: createHash('sha256').update(extraBytes).digest('hex') });
  releaseManifest.stage.packages.sort((a, b) => a.package.localeCompare(b.package));
  writeFileSync(releaseManifestPath, JSON.stringify(releaseManifest));

  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-owned', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry, platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  }), /runtime workspace dependency closure/);
  assert.equal(f.publishCalls.length, 0, 'extra artifacts are rejected before publishing any package');
});

test('rejects a Marketplace-owned runtime dependency version outside its declared range', async t => {
  const f = await fixture(t, { includeMarketplaceDependency: true, marketplaceDependencyRange: '^2.0.0' });
  await assert.rejects(deliverMarketplaceCandidate({
    artifactsDir: f.artifactsDir, candidate, tag: 'candidate-owned', releaseConfig: f.releaseConfig,
    expectedRegistry: f.registry, platformArtifactsDir: f.platformArtifactsDir,
    publishPackage: f.publishPackage, retryDelayMs: 0,
  }), /requires @kb-labs\/shared-runtime@\^2\.0\.0, but candidate provides 1\.2\.0/);
  assert.equal(f.publishCalls.length, 0, 'a target version mismatch fails before publication');
});

function setPlatformRegistry(f) {
  for (const [name, bytes] of Object.entries(f.platformBytes)) f.files.set(`${name}@${name === '@kb-labs/sdk' ? '2.0.0' : '3.0.0'}`, bytes);
}
