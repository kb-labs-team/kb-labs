import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMarketplaceReleaseManifest } from './marketplace-release-artifact.mjs';

function writeMarketplaceReleaseFixture(root, platformReleaseConfig, platformVersion = '2.0.0') {
  const marketplaceDir = join(root, 'marketplace-artifacts');
  mkdirSync(marketplaceDir, { recursive: true });
  addMissingMarketplaceFixturePackages(platformReleaseConfig, root, join(root, 'fixture-packages'), marketplaceDir, []);
  const artifacts = [];
  for (const packageName of [...platformReleaseConfig.marketplacePackages, ...(platformReleaseConfig.marketplacePlugins ?? [])]) {
    const tarball = readdirSync(marketplaceDir).find(name => name.startsWith(`${packageName.split('/').at(-1)}-`) && name.endsWith('.tgz'));
    const sha256 = execFileSync('shasum', ['-a', '256', join(marketplaceDir, tarball)], { encoding: 'utf8' }).split(' ')[0];
    const version = JSON.parse(execFileSync('tar', ['-xOzf', join(marketplaceDir, tarball), 'package/package.json'], { encoding: 'utf8' })).version;
    artifacts.push({ name: packageName, version, tarball, sha256 });
  }
  writeFileSync(join(marketplaceDir, 'manifest.json'), JSON.stringify(artifacts));
  createMarketplaceReleaseManifest({ artifactsDir: marketplaceDir, config: platformReleaseConfig,
    candidate: { ...testMarketplaceCandidate, platformVersion }, outputPath: join(marketplaceDir, 'marketplace-release-manifest.json') });
}

const testMarketplaceCandidate = { id: 'test-candidate', commitSha: 'a'.repeat(40), runId: '123456789', platformVersion: '2.0.0' };

function addMissingMarketplaceFixturePackages(platformReleaseConfig, root, packageRoot, marketplaceDir, existingArtifacts) {
  const existing = new Set(existingArtifacts.map(item => item.name));
  const slotForPackage = new Map();
  for (const [slot, specifier] of Object.entries(platformReleaseConfig.adapters)) {
    slotForPackage.set(adapterPackageRoot(specifier), [...(slotForPackage.get(adapterPackageRoot(specifier)) ?? []), slot]);
  }
  slotForPackage.set('@kb-labs/adapters-openai', ['llm', 'embeddings']);
  const implementation = {
    storage: 'IStorage', cache: 'ICache', eventBus: 'IEventBus', documentDatabase: 'IDocumentDatabase',
    kvStore: 'IKVStore', vectorStore: 'IVectorStore', logger: 'ILogger', logRingBuffer: 'ILogRingBuffer', logPersistence: 'ILogPersistence',
    analytics: 'IAnalytics', serviceTransport: 'IServiceTransport', llm: 'ILLM', embeddings: 'IEmbeddings',
  };
  for (const packageName of platformReleaseConfig.marketplacePackages) {
    if (existing.has(packageName)) continue;
    const slots = slotForPackage.get(packageName) ?? [];
    const provides = slots.length ? slots : ['extension'];
    const manifest = {
      schema: 'kb.adapter/1', id: testAdapterID(packageName), name: packageName,
      version: '1.0.0', implements: provides.map(slot => implementation[slot] ?? 'IExtension'),
      ...(slots.length ? { defaultFor: Object.fromEntries(slots.map(slot => [slot, []])) } : {}),
    };
    const artifact = packageArtifact(root, packageRoot, marketplaceDir, packageName, '2.0.0', JSON.stringify(manifest));
    existingArtifacts.push(artifact);
  }
  for (const packageName of platformReleaseConfig.marketplacePlugins ?? []) {
    if (existing.has(packageName)) continue;
    const pluginID = `test-${packageName.split('/').pop()}`;
    const manifest = { schema: 'kb.plugin/3', id: pluginID };
    const artifact = packageArtifact(root, packageRoot, marketplaceDir, packageName, '2.0.0', JSON.stringify(manifest));
    existingArtifacts.push(artifact);
  }
}

function testAdapterID(packageName) {
  return ({
    '@kb-labs/adapters-fs': 'fs-storage',
    '@kb-labs/adapters-state-broker': 'state-broker',
    '@kb-labs/adapters-eventbus-cache': 'eventbus-cache',
    '@kb-labs/adapters-sqlite': 'sqlite-stores',
    '@kb-labs/adapters-pino': 'pino-logger',
    '@kb-labs/adapters-log-ringbuffer': 'log-ringbuffer',
    '@kb-labs/adapters-log-document': 'log-document',
    '@kb-labs/adapters-analytics-sqlite': 'analytics-sqlite',
    '@kb-labs/adapters-service-transport-http': 'service-transport-http',
  })[packageName] ?? `test-${packageName.split('/').pop()}`;
}

function adapterPackageRoot(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function packageArtifact(root, packageRoot, stage, name, version, manifest, extra = {}, files = {}) {
  const packageDir = join(packageRoot, 'package');
  rmSync(packageDir, { recursive: true, force: true });
  mkdirSync(join(packageDir, 'dist'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name, version, ...extra }));
  if (manifest) writeFileSync(join(packageDir, 'dist/manifest.json'), manifest);
  else writeFileSync(join(packageDir, 'dist/index.js'), 'release-index package fixture\n');
  if (name === '@kb-labs/workflow-daemon' || name === '@kb-labs/gateway-app') {
    files = {
      'kb-create.requirements.json': JSON.stringify({ schema: 'kb.create.requirements/v1', requirements: [{ id: 'gateway.access.mode', path: '/gateway/access/mode', default: 'local' }] }),
      ...files,
    };
  }
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(join(packageDir, relative, '..'), { recursive: true });
    writeFileSync(join(packageDir, relative), content);
  }
  const filename = `${name.split('/').pop()}-${version}.tgz`;
  const tarball = join(stage, filename);
  const result = spawnSync('tar', ['-czf', tarball, '-C', packageRoot, 'package'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const sha256 = execFileSync('shasum', ['-a', '256', tarball], { encoding: 'utf8' }).split(' ')[0];
  return { name, version, tarball: filename, sha256 };
}

export { writeMarketplaceReleaseFixture, packageArtifact, testMarketplaceCandidate, addMissingMarketplaceFixturePackages };
