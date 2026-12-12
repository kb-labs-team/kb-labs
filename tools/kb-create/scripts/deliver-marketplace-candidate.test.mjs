import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMarketplaceReleaseManifest } from './marketplace-release-artifact.mjs';
import { deliverMarketplaceCandidate, verifyMarketplaceCandidateRegistry } from './deliver-marketplace-candidate.mjs';

const candidate = { id: 'candidate-abc', commitSha: 'a'.repeat(40), runId: '123456789', platformVersion: '2.0.0' };
const packageName = '@kb-labs/adapters-fs';

async function fixture(t, { adapterSDKRange = '2.0.0' } = {}) {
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
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version: '1.2.3', dependencies: { '@kb-labs/sdk': adapterSDKRange } }));
  writeFileSync(join(packageRoot, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.adapter/1', id: 'fs-storage', version: '1.2.3', implements: 'IStorage', defaultFor: { storage: [] },
  }));
  const tarball = 'adapters-fs-1.2.3.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, tarball), '-C', root, 'package']);
  const sdkTarball = 'sdk-2.0.0.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, sdkTarball), '-C', sdkRoot, 'package']);
  const coreTarball = 'core-types-3.0.0.tgz';
  execFileSync('tar', ['-czf', join(artifactsDir, coreTarball), '-C', coreRoot, 'package']);
  const bytes = readFileSync(join(artifactsDir, tarball));
  const sdkBytes = readFileSync(join(artifactsDir, sdkTarball));
  const coreBytes = readFileSync(join(artifactsDir, coreTarball));
  writeFileSync(join(artifactsDir, 'manifest.json'), JSON.stringify([{
    name: packageName, version: '1.2.3', tarball,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }, {
    name: '@kb-labs/sdk', version: '2.0.0', tarball: sdkTarball,
    sha256: createHash('sha256').update(sdkBytes).digest('hex'),
  }, {
    name: '@kb-labs/core-types', version: '3.0.0', tarball: coreTarball,
    sha256: createHash('sha256').update(coreBytes).digest('hex'),
  }]));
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

test('promotion verifies every staged adapter tarball against exact registry bytes', async t => {
  const f = await fixture(t);
  const staged = readFileSync(join(f.artifactsDir, 'adapters-fs-1.2.3.tgz'));
  f.files.set(`${packageName}@1.2.3`, staged);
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
  assert.deepEqual(verified.results, [{ package: packageName, version: '1.2.3', status: 'verified' }]);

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
  }), /requires @kb-labs\/sdk@\^3\.0\.0, but candidate platform provides 2\.0\.0/);
  assert.equal(f.publishCalls.length, 0);
});

function setPlatformRegistry(f) {
  for (const [name, bytes] of Object.entries(f.platformBytes)) f.files.set(`${name}@${name === '@kb-labs/sdk' ? '2.0.0' : '3.0.0'}`, bytes);
}
