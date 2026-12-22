import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMarketplaceReleaseManifest } from './marketplace-release-artifact.mjs';
import { readMarketplaceReleaseManifest } from './marketplace-release-manifest.mjs';

const source = { kind: 'npm', url: 'https://registry.npmjs.org' };
const candidate = { id: 'release-abc', commitSha: 'b'.repeat(40), runId: '123456789', platformVersion: '2.0.0' };
const config = {
  adapters: { storage: '@kb-labs/adapters-fs' },
  marketplacePackages: ['@kb-labs/adapters-fs'],
  marketplaceSources: [source],
};
const adapter = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'fs-storage',
  name: 'Filesystem Storage',
  version: '1.0.0',
  implements: 'IStorage',
  defaultFor: { storage: [] },
  configSchema: { baseDir: { type: 'string' } },
};

function fixture({ dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta, additionalPackages = [], platformPackages = [], marketplaceSource = source } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kb-marketplace-verified-release-'));
  const artifactsDir = join(root, 'artifacts');
  const platformArtifactsDir = join(root, 'platform-artifacts');
  const packageRoot = join(root, 'package');
  const manifestPath = join(artifactsDir, 'marketplace-release-manifest.json');
  const packageName = '@kb-labs/adapters-fs';
  const version = '2.7.0';
  const tarball = 'adapters-fs-2.7.0.tgz';
  mkdirSync(join(packageRoot, 'dist'), { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(platformArtifactsDir, { recursive: true });
  writeFileSync(join(platformArtifactsDir, 'manifest.json'), '[]');
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
    name: packageName,
    version,
    ...(dependencies ? { dependencies } : {}),
    ...(optionalDependencies ? { optionalDependencies } : {}),
    ...(peerDependencies ? { peerDependencies } : {}),
    ...(peerDependenciesMeta ? { peerDependenciesMeta } : {}),
  }));
  writeFileSync(join(packageRoot, 'dist', 'manifest.json'), JSON.stringify(adapter));
  writeFileSync(join(packageRoot, 'dist', 'kb-create.requirements.json'), JSON.stringify({ schema: 'kb.create.requirements/v1', requirements: [] }));
  execFileSync('tar', ['-czf', join(artifactsDir, tarball), '-C', root, 'package']);
  // The actual stage sha is computed over the tarball bytes, as the release stage does.
  const bytes = readFileSync(join(artifactsDir, tarball));
  const stageManifest = [{ name: packageName, version, tarball, sha256: createHash('sha256').update(bytes).digest('hex') }];
  for (const [index, item] of additionalPackages.entries()) {
    const dependencyRoot = join(root, `dependency-${index}`);
    mkdirSync(join(dependencyRoot, 'package'), { recursive: true });
    writeFileSync(join(dependencyRoot, 'package', 'package.json'), JSON.stringify({ name: item.name, version: item.version, ...(item.packageJSON ?? {}) }));
    const dependencyTarball = `${item.name.split('/').at(-1)}-${item.version}.tgz`;
    execFileSync('tar', ['-czf', join(artifactsDir, dependencyTarball), '-C', dependencyRoot, 'package']);
    const dependencyBytes = readFileSync(join(artifactsDir, dependencyTarball));
    stageManifest.push({ name: item.name, version: item.version, tarball: dependencyTarball, sha256: createHash('sha256').update(dependencyBytes).digest('hex') });
  }
  const platformManifest = [];
  for (const [index, item] of platformPackages.entries()) {
    const stagedMatch = stageManifest.find(entry => entry.name === item.name && entry.version === item.version);
    if (stagedMatch && !item.packageJSON) {
      writeFileSync(join(platformArtifactsDir, stagedMatch.tarball), readFileSync(join(artifactsDir, stagedMatch.tarball)));
      const dependencyBytes = readFileSync(join(platformArtifactsDir, stagedMatch.tarball));
      platformManifest.push({ ...stagedMatch, sha256: createHash('sha256').update(dependencyBytes).digest('hex') });
      continue;
    }
    const dependencyRoot = join(root, `platform-dependency-${index}`);
    mkdirSync(join(dependencyRoot, 'package'), { recursive: true });
    writeFileSync(join(dependencyRoot, 'package', 'package.json'), JSON.stringify({ name: item.name, version: item.version, ...(item.packageJSON ?? {}) }));
    const dependencyTarball = `${item.name.split('/').at(-1)}-${item.version}.tgz`;
    execFileSync('tar', ['-czf', join(platformArtifactsDir, dependencyTarball), '-C', dependencyRoot, 'package']);
    const dependencyBytes = readFileSync(join(platformArtifactsDir, dependencyTarball));
    platformManifest.push({ name: item.name, version: item.version, tarball: dependencyTarball, sha256: createHash('sha256').update(dependencyBytes).digest('hex') });
  }
  writeFileSync(join(platformArtifactsDir, 'manifest.json'), JSON.stringify(platformManifest));
  writeFileSync(join(artifactsDir, 'manifest.json'), JSON.stringify(stageManifest));
  createMarketplaceReleaseManifest({ artifactsDir, config: { ...config, marketplaceSources: [marketplaceSource] }, candidate, outputPath: manifestPath });
  return { root, artifactsDir, platformArtifactsDir, manifestPath, marketplaceSource };
}

test('reader accepts internal runtime dependencies and checks exact closure after reading every archive', () => {
  const f = fixture({
    dependencies: { '@kb-labs/shared-contracts': '^4.2.0' },
    additionalPackages: [{ name: '@kb-labs/shared-contracts', version: '4.2.0' }],
  });
  try {
    const result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.deepEqual(result.adapters.map(row => row.package), ['@kb-labs/adapters-fs']);
    assert.deepEqual(result.marketplaceDefaults.map(row => row.package), ['@kb-labs/adapters-fs']);
    assert.deepEqual(result.adapters[0].runtimeDependencies.map(({ from, package: name, range, version, dependencyType, owner }) => ({ from, name, range, version, dependencyType, owner })), [
      { from: '@kb-labs/adapters-fs', name: '@kb-labs/shared-contracts', range: '^4.2.0', version: '4.2.0', dependencyType: 'dependency', owner: 'marketplace' },
    ]);
    assert.deepEqual(result.adapters[0].runtimeDependencies[0].source, source);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('reader rejects staged Marketplace packages outside the complete runtime closure', () => {
  const f = fixture();
  try {
    const dependencyRoot = join(f.root, 'unrelated');
    mkdirSync(join(dependencyRoot, 'package'), { recursive: true });
    writeFileSync(join(dependencyRoot, 'package', 'package.json'), JSON.stringify({ name: '@kb-labs/unrelated', version: '1.0.0' }));
    const tarball = 'unrelated-1.0.0.tgz';
    execFileSync('tar', ['-czf', join(f.artifactsDir, tarball), '-C', dependencyRoot, 'package']);
    const bytes = readFileSync(join(f.artifactsDir, tarball));
    const stageManifestPath = join(f.artifactsDir, 'manifest.json');
    const stageManifest = JSON.parse(readFileSync(stageManifestPath, 'utf8'));
    stageManifest.push({ name: '@kb-labs/unrelated', version: '1.0.0', tarball, sha256: createHash('sha256').update(bytes).digest('hex') });
    writeFileSync(stageManifestPath, JSON.stringify(stageManifest));
    const release = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    release.stage.manifestSha256 = createHash('sha256').update(readFileSync(stageManifestPath)).digest('hex');
    release.stage.packages.push({ package: '@kb-labs/unrelated', version: '1.0.0', sha256: createHash('sha256').update(bytes).digest('hex') });
    writeFileSync(f.manifestPath, JSON.stringify(release));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /runtime workspace dependency closure/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('projects only metadata and pins tied to the verified Marketplace candidate bytes', () => {
  const f = fixture();
  try {
    const result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.equal(result.adapters[0].id, 'fs-storage');
    assert.equal(result.marketplaceDefaults[0].version, '2.7.0');
    assert.equal(result.marketplaceDefaults[0].sha256, result.adapters[0].sha256);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('fails closed when the verified Marketplace candidate manifest is absent', () => {
  assert.throws(() => readMarketplaceReleaseManifest({
    path: undefined,
    artifactsDir: '/does/not/exist',
    platformArtifactsDir: '/does/not/exist',
    expectedCandidate: candidate,
    expectedMarketplacePackages: config.marketplacePackages,
    configuredAdapters: ['@kb-labs/adapters-fs'],
    marketplaceSources: [source],
  }), /verified Marketplace release manifest is required/i);
});

test('rejects candidate identity and stage manifest substitution', () => {
  const f = fixture();
  try {
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: { ...candidate, commitSha: 'c'.repeat(40) },
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /commitSha does not match/i);
    writeFileSync(join(f.artifactsDir, 'manifest.json'), '[]');
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /stage manifest digest does not match/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects substituted tarball bytes and metadata/pin digests detached from stage evidence', () => {
  const f = fixture();
  try {
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.marketplaceDefaults[0].sha256 = 'f'.repeat(64);
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /pin does not match staged package evidence/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects Marketplace pins bound to a different platform candidate version', () => {
  const f = fixture();
  try {
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.marketplaceDefaults[0].platformVersion = '2.1.0';
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /platformVersion/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('reader recalculates Marketplace SRI from the verified tarball bytes', () => {
  const f = fixture();
  try {
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.marketplaceDefaults[0].integrity = `sha256-${createHash('sha256').update('different bytes').digest('base64')}`;
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /derived from verified Marketplace tarball/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('reader emits canonical sha512 for npm pins, accepts verified sha256 npm pins, and rejects tampered digests', () => {
  const f = fixture();
  try {
    const stageEntries = JSON.parse(readFileSync(join(f.artifactsDir, 'manifest.json'), 'utf8'));
    const tarballBytes = readFileSync(join(f.artifactsDir, stageEntries[0].tarball));
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    const validSha512 = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;
    const validSha256 = `sha256-${createHash('sha256').update(tarballBytes).digest('base64')}`;
    assert.equal(manifest.marketplaceDefaults[0].integrity, validSha512);

    const canonicalResult = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.equal(canonicalResult.marketplaceDefaults[0].integrity, validSha512);

    manifest.marketplaceDefaults[0].integrity = validSha256;
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    const sha256Result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.equal(sha256Result.marketplaceDefaults[0].integrity, validSha256);

    manifest.marketplaceDefaults[0].integrity = `sha512-${createHash('sha512').update('different bytes').digest('base64')}`;
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /derived from verified Marketplace tarball/);

    manifest.marketplaceDefaults[0].integrity = `sha256-${createHash('sha256').update('different bytes').digest('base64')}`;
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /derived from verified Marketplace tarball/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('reader rejects historical sha512 SRI on registry source pins', () => {
  const registrySource = { kind: 'registry', url: 'https://marketplace.example.test' };
  const f = fixture({ marketplaceSource: registrySource });
  try {
    const stageEntries = JSON.parse(readFileSync(join(f.artifactsDir, 'manifest.json'), 'utf8'));
    const tarballBytes = readFileSync(join(f.artifactsDir, stageEntries[0].tarball));
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.marketplaceDefaults[0].integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [registrySource],
    }), /derived from verified Marketplace tarball/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('reader recalculates adapter metadata from the verified tarball manifest', () => {
  const f = fixture();
  try {
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.adapters[0].provides = ['embeddings'];
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /derived from verified Marketplace tarball/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('projects exact platform artifacts for dependencies and required peers, skipping optional peers', () => {
  const f = fixture({
    dependencies: { '@kb-labs/core-platform': '^5.1.0' },
    peerDependencies: { '@kb-labs/sdk': '^3.0.0', '@kb-labs/optional-hook': '^1.0.0' },
    peerDependenciesMeta: { '@kb-labs/optional-hook': { optional: true } },
    additionalPackages: [
      { name: '@kb-labs/core-platform', version: '5.1.2' },
      { name: '@kb-labs/sdk', version: '3.2.0' },
    ],
    platformPackages: [
      { name: '@kb-labs/core-platform', version: '5.1.2' },
      { name: '@kb-labs/sdk', version: '3.2.0' },
    ],
  });
  try {
    const result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.deepEqual(result.adapters[0].runtimeDependencies.map(({ from, package: name, range, version, dependencyType, owner }) => ({ from, name, range, version, dependencyType, owner })), [
      { from: '@kb-labs/adapters-fs', name: '@kb-labs/core-platform', range: '^5.1.0', version: '5.1.2', dependencyType: 'dependency', owner: 'platform' },
      { from: '@kb-labs/adapters-fs', name: '@kb-labs/sdk', range: '^3.0.0', version: '3.2.0', dependencyType: 'peer', owner: 'platform' },
    ]);
    for (const dep of result.adapters[0].runtimeDependencies) {
      assert.match(dep.sha256, /^[a-f0-9]{64}$/);
      assert.match(dep.integrity, /^sha512-/);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('accepts and materializes a Registry Marketplace-owned required peer with sha256 SRI', () => {
  const registrySource = { kind: 'registry', url: 'https://marketplace.example.test' };
  const f = fixture({
    peerDependencies: { '@kb-labs/shared-contracts': '^4.2.0' },
    additionalPackages: [{ name: '@kb-labs/shared-contracts', version: '4.2.0' }],
    marketplaceSource: registrySource,
  });
  try {
    const result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [registrySource],
    });
    assert.deepEqual(
      result.adapters[0].runtimeDependencies.map(({ from, package: name, range, version, dependencyType, owner, source: depSource }) => ({
        from,
        name,
        range,
        version,
        dependencyType,
        owner,
        depSource,
      })),
      [{
        from: '@kb-labs/adapters-fs',
        name: '@kb-labs/shared-contracts',
        range: '^4.2.0',
        version: '4.2.0',
        dependencyType: 'peer',
        owner: 'marketplace',
        depSource: registrySource,
      }],
    );
    assert.match(result.adapters[0].runtimeDependencies[0].integrity, /^sha256-/);
    assert.match(result.marketplaceDefaults[0].integrity, /^sha256-/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects a Marketplace-owned required peer from an unsupported source kind', () => {
  const registrySource = { kind: 'registry', url: 'https://marketplace.example.test' };
  const f = fixture({
    peerDependencies: { '@kb-labs/shared-contracts': '^4.2.0' },
    additionalPackages: [{ name: '@kb-labs/shared-contracts', version: '4.2.0' }],
    marketplaceSource: registrySource,
  });
  try {
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
    manifest.marketplaceDefaults[0].source = { kind: 'git', url: 'https://marketplace.example.test' };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [{ kind: 'git', url: 'https://marketplace.example.test' }],
    }), /source must declare kind npm or registry/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('prefers the active platform candidate when a shared package is versioned across both candidates', () => {
  const packageName = '@kb-labs/core-config';
  const f = fixture({
    dependencies: { [packageName]: '^2.0.0' },
    additionalPackages: [{ name: packageName, version: '2.0.0' }],
    platformPackages: [{ name: packageName, version: '2.1.0-cand.abc123' }],
  });
  try {
    const result = readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    assert.deepEqual(result.adapters[0].runtimeDependencies.map(({ package: name, version, owner }) => ({ name, version, owner })), [
      { name: packageName, version: '2.1.0-cand.abc123', owner: 'platform' },
    ]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects different bytes for the same package version across candidate sets', () => {
  const packageName = '@kb-labs/core-config';
  const f = fixture({
    dependencies: { [packageName]: '^2.0.0' },
    additionalPackages: [{ name: packageName, version: '2.0.0', packageJSON: { marker: 'marketplace' } }],
    platformPackages: [{ name: packageName, version: '2.0.0', packageJSON: { marker: 'platform' } }],
  });
  try {
    const marketplaceEntry = JSON.parse(readFileSync(join(f.artifactsDir, 'manifest.json'), 'utf8')).find(row => row.name === packageName);
    const platformEntry = JSON.parse(readFileSync(join(f.platformArtifactsDir, 'manifest.json'), 'utf8')).find(row => row.name === packageName);
    assert.notEqual(marketplaceEntry.sha256, platformEntry.sha256, 'fixture must contain different bytes at the same exact version');
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /conflicting exact artifacts for @kb-labs\/core-config/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('emits sha512 for npm marketplace deps and sha256 for registry marketplace deps without cross-set collision', () => {
  const npmFixture = fixture({
    dependencies: {
      '@kb-labs/core-config': '^2.0.0',
      '@kb-labs/shared-contracts': '^4.2.0',
    },
    additionalPackages: [
      { name: '@kb-labs/core-config', version: '2.0.0' },
      { name: '@kb-labs/shared-contracts', version: '4.2.0' },
    ],
    platformPackages: [
      { name: '@kb-labs/core-config', version: '2.0.0' },
    ],
  });
  const registrySource = { kind: 'registry', url: 'https://marketplace.example.test' };
  const registryFixture = fixture({
    dependencies: {
      '@kb-labs/core-config': '^2.0.0',
      '@kb-labs/shared-contracts': '^4.2.0',
    },
    additionalPackages: [
      { name: '@kb-labs/core-config', version: '2.0.0' },
      { name: '@kb-labs/shared-contracts', version: '4.2.0' },
    ],
    platformPackages: [
      { name: '@kb-labs/core-config', version: '2.0.0' },
    ],
    marketplaceSource: registrySource,
  });
  try {
    const npmResult = readMarketplaceReleaseManifest({
      path: npmFixture.manifestPath,
      artifactsDir: npmFixture.artifactsDir,
      platformArtifactsDir: npmFixture.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    });
    const npmByPackage = new Map(npmResult.adapters[0].runtimeDependencies.map(dep => [dep.package, dep]));
    const npmPlatformBytes = readFileSync(join(npmFixture.platformArtifactsDir, 'core-config-2.0.0.tgz'));
    const npmMarketplaceBytes = readFileSync(join(npmFixture.artifactsDir, 'shared-contracts-4.2.0.tgz'));
    assert.equal(npmByPackage.get('@kb-labs/core-config').integrity, `sha512-${createHash('sha512').update(npmPlatformBytes).digest('base64')}`);
    assert.equal(npmByPackage.get('@kb-labs/shared-contracts').integrity, `sha512-${createHash('sha512').update(npmMarketplaceBytes).digest('base64')}`);

    const registryResult = readMarketplaceReleaseManifest({
      path: registryFixture.manifestPath,
      artifactsDir: registryFixture.artifactsDir,
      platformArtifactsDir: registryFixture.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [registrySource],
    });
    const registryByPackage = new Map(registryResult.adapters[0].runtimeDependencies.map(dep => [dep.package, dep]));
    const registryPlatformDep = registryByPackage.get('@kb-labs/core-config');
    const registryMarketplaceDep = registryByPackage.get('@kb-labs/shared-contracts');
    assert.equal(registryPlatformDep.owner, 'platform');
    assert.equal(registryMarketplaceDep.owner, 'marketplace');
    const registryPlatformBytes = readFileSync(join(registryFixture.platformArtifactsDir, 'core-config-2.0.0.tgz'));
    const registryMarketplaceBytes = readFileSync(join(registryFixture.artifactsDir, 'shared-contracts-4.2.0.tgz'));
    assert.equal(registryPlatformDep.integrity, `sha512-${createHash('sha512').update(registryPlatformBytes).digest('base64')}`);
    assert.equal(registryMarketplaceDep.integrity, `sha256-${createHash('sha256').update(registryMarketplaceBytes).digest('base64')}`);
  } finally {
    rmSync(npmFixture.root, { recursive: true, force: true });
    rmSync(registryFixture.root, { recursive: true, force: true });
  }
});

test('rejects candidate target versions that do not satisfy Marketplace dependency ranges', () => {
  const f = fixture({
    dependencies: { '@kb-labs/core-platform': '^5.1.0' },
    additionalPackages: [{ name: '@kb-labs/core-platform', version: '5.2.0' }],
    platformPackages: [{ name: '@kb-labs/core-platform', version: '6.0.0' }],
  });
  try {
    assert.throws(() => readMarketplaceReleaseManifest({
      path: f.manifestPath,
      artifactsDir: f.artifactsDir,
      platformArtifactsDir: f.platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: ['@kb-labs/adapters-fs'],
      marketplaceSources: [source],
    }), /requires @kb-labs\/core-platform@\^5\.1\.0, but candidate provides 6\.0\.0/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
