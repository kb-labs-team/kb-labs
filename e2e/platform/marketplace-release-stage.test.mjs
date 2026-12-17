import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import semver from 'semver';
import { clearJourneyMarketplaceStages, formatMarketplaceCandidateVersion, prepareJourneyMarketplaceReleaseStage, prepareMarketplaceReleaseStage, rewriteMarketplaceCandidateManifest } from './marketplace-release-stage.mjs';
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

test('clears every stale per-target Marketplace stage before a new index pass', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-cleanup-'));
  try {
    for (const name of ['marketplace-artifacts', 'marketplace-artifacts-2.0.0-aaa', 'marketplace-artifacts-2.1.0-bbb', 'keep-this']) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'marker'), 'present');
    }
    clearJourneyMarketplaceStages(root);
    assert.equal(existsSync(join(root, 'marketplace-artifacts')), false);
    assert.equal(existsSync(join(root, 'marketplace-artifacts-2.0.0-aaa')), false);
    assert.equal(existsSync(join(root, 'marketplace-artifacts-2.1.0-bbb')), false);
    assert.equal(existsSync(join(root, 'keep-this', 'marker')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Marketplace candidate digest with leading zero remains valid SemVer', () => {
  const version = formatMarketplaceCandidateVersion('2.1.0', '0'.repeat(12));
  assert.equal(version, '2.1.0-cand.marketplace.h000000000000');
  assert.equal(semver.valid(version), version);
  assert.equal(semver.prerelease(version)[0], 'cand');
});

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

// cases: S-375.1, S-375.7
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
    const sharedBytes = readFileSync(shared.artifactPath);
    const sharedDigest = createHash('sha256').update(sharedBytes).digest('hex');
    writeFileSync(join(platformArtifactsDir, shared.filename), sharedBytes);
    writeFileSync(join(platformArtifactsDir, 'manifest.json'), JSON.stringify([{
      name: shared.packageJSON.name, version: shared.packageJSON.version, tarball: shared.filename, sha256: sharedDigest,
    }]));
    const staged = prepareMarketplaceReleaseStage({
      artifacts: [adapter, shared, unrelated],
      config,
      candidate,
      outputDir: output,
      platformArtifactsDir,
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
    assert.deepEqual(verified.adapters[0].runtimeDependencies.map(({ package: name, owner, sha256 }) => ({ name, owner, sha256 })), [
      { name: shared.packageJSON.name, owner: 'platform', sha256: sharedDigest },
    ]);

    writeFileSync(join(platformArtifactsDir, shared.filename), 'altered shared archive');
    assert.throws(() => prepareMarketplaceReleaseStage({
      artifacts: [adapter, shared], config, candidate, platformArtifactsDir, outputDir: join(root, 'altered-candidate'),
    }), /tarball digest differs for @kb-labs\/shared-http/);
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

// cases: S-375.1, S-375.7
test('builds a candidate Marketplace stage from exact platform tarballs and rejects altered stage inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'journey-marketplace-update-stage-'));
  try {
    const adapter = artifact(root, '@kb-labs/adapters-test', '1.2.3', {
      dependencies: { '@kb-labs/shared-http': '^2.0.0' },
    }, {
      schema: 'kb.adapter/1', id: 'test-storage', version: '1.0.0', implements: 'IStorage',
      defaultFor: { storage: [] }, configSchema: {}, compatibility: { platformRange: '^2.0.0', sdkRange: '^2.0.0' },
    });
    const shared = artifact(root, '@kb-labs/shared-http', '2.0.0', {}, undefined);
    const plugin = artifact(root, '@kb-labs/commit', '1.0.0', {
      dependencies: { '@kb-labs/plugin-helper': '^1.0.0' },
    }, { schema: 'kb.plugin/3', id: '@kb-labs/commit' });
    const helper = artifact(root, '@kb-labs/plugin-helper', '1.0.0', {}, undefined);
    const baseDir = join(root, 'base-marketplace');
    const platformDir = join(root, 'platform-candidate');
    const candidateDir = join(root, 'candidate-marketplace');
    const registryDir = join(root, 'journey-registry');
    mkdirSync(platformDir, { recursive: true });
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(join(platformDir, 'manifest.json'), '[]');
    const marketplaceConfig = {
      ...config,
      adapters: { storage: '@kb-labs/adapters-test' },
      marketplacePlugins: ['@kb-labs/commit'],
    };
    const base = prepareMarketplaceReleaseStage({
      artifacts: [adapter, shared, plugin, helper], config: marketplaceConfig, candidate, outputDir: baseDir,
    });
    const platformShared = artifact(root, '@kb-labs/shared-http', '2.1.0-cand.fixture', {}, undefined);
    const platformBytes = readFileSync(platformShared.artifactPath);
    const platformEntry = {
      name: '@kb-labs/shared-http', version: '2.1.0-cand.fixture', tarball: platformShared.filename,
      sha256: createHash('sha256').update(platformBytes).digest('hex'),
    };
    writeFileSync(join(platformDir, platformEntry.tarball), platformBytes);
    writeFileSync(join(platformDir, 'manifest.json'), JSON.stringify([platformEntry]));
    const candidateStage = { ...candidate, platformVersion: '2.1.0-cand.fixture' };

    const updated = prepareJourneyMarketplaceReleaseStage({
      marketplaceArtifactsDir: baseDir,
      platformArtifactsDir: platformDir,
      config: marketplaceConfig,
      candidate: candidateStage,
      updateVersion: candidateStage.platformVersion,
      outputDir: candidateDir,
      publishDir: registryDir,
    });

    const updatedAdapter = updated.packages.find(row => row.name === '@kb-labs/adapters-test');
    const updatedShared = updated.packages.find(row => row.name === '@kb-labs/shared-http');
    assert.ok(semver.prerelease(updatedAdapter.version), 'Marketplace update package is a prerelease so Verdaccio will not promote it to latest');
    assert.equal(semver.prerelease(updatedAdapter.version)[0], 'cand', 'publisher assigns the candidate dist-tag');
    const publisher = readFileSync(new URL('../publisher/publish.sh', import.meta.url), 'utf8');
    assert.match(publisher, /\*-\*\) prerelease="\$\{version#\*-\}"; tag_args="--tag \$\{prerelease%%\.\*\}"/,
      'the publisher sends prerelease Marketplace packages to their candidate dist-tag');
    assert.equal(updatedShared.version, candidateStage.platformVersion);
    assert.equal(updatedShared.sha256, platformEntry.sha256, 'shared package uses the exact platform candidate bytes');
    assert.equal(updated.manifest.marketplaceDefaults[0].version, updatedAdapter.version);
    assert.equal(updated.manifest.marketplaceDefaults[0].platformVersion, candidateStage.platformVersion);
    assert.equal(existsSync(join(registryDir, updatedAdapter.tarball)), true, 'Marketplace candidate tarball is published to the isolated registry input');
    const updatedAdapterJSON = JSON.parse(execFileSync('tar', [
      '-xOzf', join(candidateDir, updatedAdapter.tarball), 'package/package.json',
    ], { encoding: 'utf8' }));
    assert.equal(updatedAdapterJSON.dependencies['@kb-labs/shared-http'], candidateStage.platformVersion);
    assert.equal(updatedAdapterJSON.version, updatedAdapter.version);
    const updatedAdapterManifest = JSON.parse(execFileSync('tar', [
      '-xOzf', join(candidateDir, updatedAdapter.tarball), 'package/dist/manifest.json',
    ], { encoding: 'utf8' }));
    assert.ok(semver.satisfies(candidateStage.platformVersion,
      updatedAdapterManifest.compatibility.platformRange, { includePrerelease: true }),
    'candidate adapter remains compatible with its platform target');
    assert.equal(base.packages.find(row => row.name === '@kb-labs/adapters-test').version, '1.2.3', 'base Marketplace artifacts remain unchanged');

    assert.ok(updated.packages.some(row => row.name === '@kb-labs/commit'), 'update stage retains plugin artifacts for manifest verification');
    assert.ok(updated.packages.some(row => row.name === '@kb-labs/plugin-helper'), 'update stage retains the plugin runtime closure');
    const updatedPlugin = updated.packages.find(row => row.name === '@kb-labs/commit');
    const updatedHelper = updated.packages.find(row => row.name === '@kb-labs/plugin-helper');
    assert.equal(existsSync(join(registryDir, updatedPlugin.tarball)), false,
      'update plugin roots are not published when no default adapter requires them');
    assert.equal(existsSync(join(registryDir, updatedHelper.tarball)), false,
      'plugin-only runtime helpers are not published to the shared candidate registry');

    writeFileSync(join(candidateDir, 'stale-stage-file'), 'stale');
    const rebuilt = prepareJourneyMarketplaceReleaseStage({
      marketplaceArtifactsDir: baseDir,
      platformArtifactsDir: platformDir,
      config: marketplaceConfig,
      candidate: candidateStage,
      updateVersion: candidateStage.platformVersion,
      outputDir: candidateDir,
      publishDir: registryDir,
    });
    assert.equal(existsSync(join(candidateDir, 'stale-stage-file')), false, 'repeated prepare pass replaces its previous stage');
    for (const packageName of ['@kb-labs/adapters-test', '@kb-labs/shared-http']) {
      assert.equal(rebuilt.packages.find(row => row.name === packageName).sha256,
        updated.packages.find(row => row.name === packageName).sha256,
        `${packageName} keeps the exact bytes used by the shared candidate registry`);
    }
    assert.ok(rebuilt.manifest.plugins.some(row => row.package === '@kb-labs/commit'),
      'the rebuilt per-target stage still verifies configured plugin metadata');

    writeFileSync(join(platformDir, platformEntry.tarball), 'altered platform archive');
    assert.throws(() => prepareJourneyMarketplaceReleaseStage({
      marketplaceArtifactsDir: baseDir,
      platformArtifactsDir: platformDir,
      config: marketplaceConfig,
      candidate: candidateStage,
      updateVersion: candidateStage.platformVersion,
      outputDir: candidateDir,
      publishDir: registryDir,
    }), /tarball digest differs for @kb-labs\/shared-http/);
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

test('manifest-only rebind updates platform metadata without repacking its Marketplace artifacts', () => {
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
