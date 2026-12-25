import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMarketplaceReleaseManifest, selectMarketplaceCandidateSource } from './marketplace-release-artifact.mjs';

const candidate = {
  id: 'candidate-123',
  commitSha: 'a'.repeat(40),
  runId: '987654321',
  platformVersion: '2.0.0',
};
const config = {
  adapters: { storage: '@kb-labs/adapters-fs' },
  marketplacePackages: ['@kb-labs/adapters-fs'],
  marketplaceSources: [{ kind: 'npm', url: 'https://registry.npmjs.org' }],
};
const adapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'fs-storage',
  name: 'Filesystem Storage',
  version: '1.0.0',
  implements: 'IStorage',
  defaultFor: { storage: [] },
  configSchema: { baseDir: { type: 'string' } },
  compatibility: { platformRange: '^2.0.0', sdkRange: '^2.0.0' },
};

function fixture({ packageName = '@kb-labs/adapters-fs', version = '2.7.0', adapter = adapterManifest } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kb-marketplace-candidate-'));
  const stage = join(root, 'marketplace-stage');
  const packageRoot = join(root, 'package');
  mkdirSync(join(packageRoot, 'dist'), { recursive: true });
  mkdirSync(stage);
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version }));
  writeFileSync(join(packageRoot, 'dist', 'manifest.json'), JSON.stringify(adapter));
  writeFileSync(join(packageRoot, 'dist', 'kb-create.requirements.json'), JSON.stringify({
    schema: 'kb.create.requirements/v1',
    requirements: [{ id: 'baseDir', type: 'string' }],
  }));
  const tarball = `${packageName.split('/').at(-1)}-${version}.tgz`;
  execFileSync('tar', ['-czf', join(stage, tarball), '-C', root, 'package']);
  const bytes = readFileSync(join(stage, tarball));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify([{ name: packageName, version, tarball, sha256 }]));
  return { root, stage, tarball, sha256 };
}

test('emits exact Marketplace pins and adapter metadata from verified staged bytes', () => {
  const f = fixture();
  try {
    const output = createMarketplaceReleaseManifest({
      artifactsDir: f.stage,
      config,
      candidate,
      outputPath: join(f.stage, 'marketplace-release-manifest.json'),
    });
    const manifest = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(manifest.schema, 'kb.create.marketplace-release-manifest/v3');
    assert.deepEqual(manifest.candidate, candidate);
    assert.equal(manifest.stage.manifestSha256, createHash('sha256').update(readFileSync(join(f.stage, 'manifest.json'))).digest('hex'));
    assert.deepEqual(manifest.stage.packages, [{ package: '@kb-labs/adapters-fs', version: '2.7.0', sha256: f.sha256 }]);
    assert.deepEqual(manifest.adapters, [{
      id: 'fs-storage', package: '@kb-labs/adapters-fs', version: '2.7.0', sha256: f.sha256,
      tarball: 'https://registry.npmjs.org/@kb-labs/adapters-fs/-/adapters-fs-2.7.0.tgz',
      provides: ['storage'], defaultFor: ['storage'], config: [{ id: 'baseDir', type: 'string' }],
      platformRange: '^2.0.0', sdkRange: '^2.0.0',
    }]);
    assert.deepEqual(manifest.marketplaceDefaults, [{
      id: 'fs-storage', package: '@kb-labs/adapters-fs', version: '2.7.0', platformVersion: '2.0.0', sha256: f.sha256,
      integrity: `sha512-${createHash('sha512').update(readFileSync(join(f.stage, f.tarball))).digest('base64')}`,
      source: config.marketplaceSources[0],
    }]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('emits sha256 SRI for registry source marketplaceDefaults', () => {
  const f = fixture();
  try {
    const registrySource = { kind: 'registry', url: 'https://marketplace.example.test' };
    const output = createMarketplaceReleaseManifest({
      artifactsDir: f.stage,
      config: { ...config, marketplaceSources: [registrySource] },
      candidate,
      outputPath: join(f.stage, 'marketplace-release-manifest.json'),
    });
    const manifest = JSON.parse(readFileSync(output, 'utf8'));
    assert.deepEqual(manifest.marketplaceDefaults, [{
      id: 'fs-storage', package: '@kb-labs/adapters-fs', version: '2.7.0', platformVersion: '2.0.0', sha256: f.sha256,
      integrity: `sha256-${createHash('sha256').update(readFileSync(join(f.stage, f.tarball))).digest('base64')}`,
      source: registrySource,
    }]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects bytes that differ from the stage manifest digest', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.stage, f.tarball), 'substituted bytes');
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate }), /sha256.*does not match/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects package name or version that differs from stage identity', () => {
  const f = fixture({ packageName: '@kb-labs/adapters-other' });
  try {
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate }), /missing @kb-labs\/adapters-fs/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects non-adapter package manifests and incomplete candidate identity', () => {
  const f = fixture({ adapter: { ...adapterManifest, schema: 'kb.plugin/3' } });
  try {
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate }), /does not contain kb.adapter\/1/i);
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate: { ...candidate, commitSha: '' } }), /candidate.*commitSha/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('rejects missing and duplicate Marketplace stage packages', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.stage, 'manifest.json'), '[]');
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate }), /stage does not contain configured adapter\/plugin roots/i);
    writeFileSync(join(f.stage, 'manifest.json'), JSON.stringify([
      { name: '@kb-labs/adapters-fs', version: '2.7.0', tarball: f.tarball, sha256: f.sha256 },
      { name: '@kb-labs/adapters-fs', version: '2.7.0', tarball: f.tarball, sha256: f.sha256 },
    ]));
    assert.throws(() => createMarketplaceReleaseManifest({ artifactsDir: f.stage, config, candidate }), /duplicate Marketplace stage package/i);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('emits product plugin identity and exact tarball pins from verified Marketplace bytes', () => {
  const f = fixture();
  try {
    const pluginName = '@kb-labs/commit';
    const pluginVersion = '2.120.1';
    const pluginRoot = join(f.root, 'plugin-package');
    mkdirSync(join(pluginRoot, 'package', 'dist'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package', 'package.json'), JSON.stringify({ name: pluginName, version: pluginVersion }));
    writeFileSync(join(pluginRoot, 'package', 'dist', 'manifest.json'), JSON.stringify({
      schema: 'kb.plugin/3', id: pluginName, version: '0.1.0',
    }));
    const tarball = 'commit-2.120.1.tgz';
    execFileSync('tar', ['-czf', join(f.stage, tarball), '-C', pluginRoot, 'package']);
    const bytes = readFileSync(join(f.stage, tarball));
    const stage = JSON.parse(readFileSync(join(f.stage, 'manifest.json'), 'utf8'));
    stage.push({ name: pluginName, version: pluginVersion, tarball, sha256: createHash('sha256').update(bytes).digest('hex') });
    writeFileSync(join(f.stage, 'manifest.json'), JSON.stringify(stage));

    const pluginConfig = { ...config, marketplacePlugins: [pluginName] };
    const output = createMarketplaceReleaseManifest({
      artifactsDir: f.stage, config: pluginConfig, candidate,
      outputPath: join(f.stage, 'marketplace-release-manifest.json'),
    });
    const manifest = JSON.parse(readFileSync(output, 'utf8'));
    assert.deepEqual(manifest.plugins, [{
      id: pluginName,
      package: pluginName,
      version: pluginVersion,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      tarball: `https://registry.npmjs.org/${pluginName}/-/${tarball}`,
    }]);
    assert.equal(manifest.marketplaceDefaults.length, 1, 'plugin metadata does not become an adapter default pin');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('selects the npm delivery source for [registry, npm] and rejects invalid dual-source orders', () => {
  const registrySource = { kind: 'registry', url: 'https://api.kblabs.ru/api/v1/registry/' };
  const npmSource = { kind: 'npm', url: 'https://registry.npmjs.org/' };
  assert.deepEqual(selectMarketplaceCandidateSource([registrySource, npmSource]), {
    kind: 'npm',
    url: 'https://registry.npmjs.org',
  });
  assert.deepEqual(selectMarketplaceCandidateSource([registrySource]), {
    kind: 'registry',
    url: 'https://api.kblabs.ru/api/v1/registry',
  });
  for (const invalid of [
    [],
    [npmSource, registrySource],
    [npmSource, npmSource],
    [registrySource, registrySource],
    [registrySource, npmSource, npmSource],
  ]) {
    assert.throws(() => selectMarketplaceCandidateSource(invalid), /Marketplace candidate/);
  }

  const f = fixture();
  try {
    const manifest = createMarketplaceReleaseManifest({
      artifactsDir: f.stage,
      config: { ...config, marketplaceSources: [registrySource, npmSource] },
      candidate,
    });
    assert.deepEqual(manifest.marketplaceDefaults[0].source, {
      kind: 'npm',
      url: 'https://registry.npmjs.org',
    });
    assert.match(manifest.marketplaceDefaults[0].integrity, /^sha512-/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
