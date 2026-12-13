import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareMarketplaceReleaseStage, rewriteMarketplaceCandidateManifest } from './marketplace-release-stage.mjs';
import { readMarketplaceReleaseManifest } from '../../tools/kb-create/scripts/marketplace-release-manifest.mjs';

const config = {
  marketplacePackages: ['@kb-labs/adapters-test'],
  marketplaceSources: [{ kind: 'npm', url: 'http://verdaccio:4873' }],
};
const candidate = {
  id: 'journey-candidate',
  commitSha: 'a'.repeat(40),
  runId: '0',
  platformVersion: '2.0.0',
};

function artifact(root, name, version, packageJSON, adapterManifest) {
  const packageRoot = join(root, name.replaceAll('/', '-'), 'package');
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name, version, ...packageJSON }));
  if (adapterManifest) {
    mkdirSync(join(packageRoot, 'dist'), { recursive: true });
    writeFileSync(join(packageRoot, 'dist/manifest.json'), JSON.stringify(adapterManifest));
  }
  const filename = `${name.split('/').at(-1)}-${version}.tgz`;
  const artifactPath = join(root, filename);
  execFileSync('tar', ['-czf', artifactPath, '-C', join(root, name.replaceAll('/', '-')), 'package']);
  return {
    filename,
    artifactPath,
    packageJSON: JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')),
  };
}

test('creates a Marketplace-only stage from exact adapter runtime closure bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-stage-'));
  try {
    const adapter = artifact(root, '@kb-labs/adapters-test', '1.2.3', {
      dependencies: { '@kb-labs/shared-http': '^2.0.0' },
    }, {
      schema: 'kb.adapter/1', id: 'test-storage', version: '1.0.0', implements: 'IStorage',
      defaultFor: { storage: [] }, configSchema: {}, compatibility: { platformRange: '^2.0.0', sdkRange: '^2.0.0' },
    });
    const shared = artifact(root, '@kb-labs/shared-http', '2.0.0', {}, undefined);
    const unrelated = artifact(root, '@kb-labs/unrelated-plugin', '1.0.0', {}, undefined);
    const output = join(root, 'marketplace-candidate');
    const platformArtifactsDir = join(root, 'platform-artifacts');
    mkdirSync(platformArtifactsDir, { recursive: true });
    writeFileSync(join(platformArtifactsDir, 'manifest.json'), '[]');
    const staged = prepareMarketplaceReleaseStage({
      artifacts: [adapter, shared, unrelated],
      config,
      candidate,
      outputDir: output,
    });

    assert.deepEqual(staged.packages.map(row => row.name), ['@kb-labs/adapters-test', '@kb-labs/shared-http']);
    assert.equal(staged.packages.some(row => row.name === '@kb-labs/unrelated-plugin'), false);
    assert.equal(staged.manifest.candidate.platformVersion, candidate.platformVersion);
    const verified = readMarketplaceReleaseManifest({
      path: staged.manifestPath,
      artifactsDir: output,
      platformArtifactsDir,
      expectedCandidate: candidate,
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: config.marketplacePackages,
      marketplaceSources: config.marketplaceSources,
    });
    assert.deepEqual(verified.adapters.map(row => row.package), config.marketplacePackages);
    assert.deepEqual(verified.marketplaceDefaults.map(row => row.sha256), [
      createHash('sha256').update(readFileSync(adapter.artifactPath)).digest('hex'),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('includes configured Marketplace plugin roots and their runtime closure', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-plugin-stage-'));
  try {
    const adapter = artifact(root, '@kb-labs/adapters-test', '1.2.3', {}, {
      schema: 'kb.adapter/1', id: 'test-storage', version: '1.0.0', implements: 'IStorage',
      defaultFor: { storage: [] }, configSchema: {}, compatibility: { platformRange: '^2.0.0', sdkRange: '^2.0.0' },
    });
    const plugin = artifact(root, '@kb-labs/mind', '2.0.0', {
      dependencies: { '@kb-labs/shared-http': '^2.0.0' },
    }, { schema: 'kb.plugin/3', id: '@kb-labs/mind' });
    const shared = artifact(root, '@kb-labs/shared-http', '2.0.0', {}, undefined);
    const output = join(root, 'marketplace-candidate');
    const platformArtifactsDir = join(root, 'platform-artifacts');
    mkdirSync(platformArtifactsDir, { recursive: true });
    writeFileSync(join(platformArtifactsDir, 'manifest.json'), '[]');

    const marketplaceConfig = { ...config, marketplacePlugins: ['@kb-labs/mind'] };
    const staged = prepareMarketplaceReleaseStage({
      artifacts: [adapter, plugin, shared],
      config: marketplaceConfig,
      candidate,
      outputDir: output,
    });

    assert.deepEqual(staged.packages.map(row => row.name), [
      '@kb-labs/adapters-test', '@kb-labs/mind', '@kb-labs/shared-http',
    ]);
    assert.deepEqual(staged.manifest.plugins.map(row => row.package), ['@kb-labs/mind']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fails closed when the E2E input lacks an adapter runtime dependency', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-stage-missing-'));
  try {
    const adapter = artifact(root, '@kb-labs/adapters-test', '1.2.3', {
      dependencies: { '@kb-labs/shared-http': '^2.0.0' },
    }, {
      schema: 'kb.adapter/1', id: 'test-storage', version: '1.0.0', implements: 'IStorage',
      defaultFor: { storage: [] }, configSchema: {},
    });
    assert.throws(() => prepareMarketplaceReleaseStage({
      artifacts: [adapter], config, candidate, outputDir: join(root, 'marketplace-candidate'),
    }), /internal workspace package/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('platform update rebinds Marketplace metadata without changing its package bytes or pins', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-rebind-'));
  try {
    const adapter = artifact(root, '@kb-labs/adapters-test', '1.2.3', {
      dependencies: { '@kb-labs/shared-http': '^2.0.0' },
    }, {
      schema: 'kb.adapter/1', id: 'test-storage', version: '1.0.0', implements: 'IStorage',
      defaultFor: { storage: [] }, configSchema: {}, compatibility: { platformRange: '^2.0.0', sdkRange: '^2.0.0' },
    });
    const shared = artifact(root, '@kb-labs/shared-http', '2.0.0', {}, undefined);
    const output = join(root, 'marketplace-candidate');
    const platformArtifactsDir = join(root, 'platform-artifacts');
    mkdirSync(platformArtifactsDir, { recursive: true });
    writeFileSync(join(platformArtifactsDir, 'manifest.json'), '[]');
    const staged = prepareMarketplaceReleaseStage({
      artifacts: [adapter, shared], config, candidate, outputDir: output,
    });
    const initialTarballs = new Map(staged.packages.map(({ tarball }) => [
      tarball, createHash('sha256').update(readFileSync(join(output, tarball))).digest('hex'),
    ]));

    rewriteMarketplaceCandidateManifest(output, config, { ...candidate, platformVersion: '2.0.1' });
    const rebound = readMarketplaceReleaseManifest({
      path: staged.manifestPath,
      artifactsDir: output,
      platformArtifactsDir,
      expectedCandidate: { ...candidate, platformVersion: '2.0.1' },
      expectedMarketplacePackages: config.marketplacePackages,
      configuredAdapters: config.marketplacePackages,
      marketplaceSources: config.marketplaceSources,
    });

    const reboundManifest = JSON.parse(readFileSync(staged.manifestPath, 'utf8'));
    assert.equal(reboundManifest.candidate.platformVersion, '2.0.1');
    assert.equal(rebound.marketplaceDefaults[0].platformVersion, '2.0.1');
    assert.equal(rebound.marketplaceDefaults[0].sha256, staged.manifest.marketplaceDefaults[0].sha256);
    for (const [tarball, digest] of initialTarballs) {
      assert.equal(createHash('sha256').update(readFileSync(join(output, tarball))).digest('hex'), digest,
        `${tarball} is unchanged by a platform-only update`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release-index Docker builder includes both verified Marketplace reader modules', () => {
  const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/marketplace-release-manifest\.mjs \/src\/kb-create\/scripts\/marketplace-release-manifest\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/marketplace-release-artifact\.mjs \/src\/kb-create\/scripts\/marketplace-release-artifact\.mjs/);
  assert.match(dockerfile, /COPY e2e\/platform\/marketplace-release-stage\.mjs \/src\/marketplace-release-stage\.mjs/);
  assert.match(dockerfile, /COPY tools\/kb-create\/scripts\/marketplace-release-artifact\.mjs \/src\/marketplace-release-artifact\.mjs/);
});
