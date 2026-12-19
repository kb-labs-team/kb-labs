import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configuredMarketplaceSources, readPlatformReleaseConfig, validatePlatformArtifactScope } from './platform-release-config.mjs';
import { releaseFlowRoots } from './release-flow-roots.mjs';

test('the platform release config binds every persistent built-in used by a fresh install', () => {
  const releaseConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
  const config = readPlatformReleaseConfig(releaseConfigPath);
  assert.deepEqual(config.marketplaceSources, [{ kind: 'npm', url: 'https://npm.kblabs.ru' }]);
  assert.deepEqual(config.marketplacePlugins, [
    '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/review', '@kb-labs/commit',
    '@kb-labs/release', '@kb-labs/quality', '@kb-labs/steward',
  ]);
  assert.ok(!config.marketplacePlugins.some(name => /e2e|fixture/.test(name)),
    'test-only plugin packages are not Marketplace release roots');
  assert.deepEqual(config.serviceSelection, {
    baselineServices: ['gateway', 'marketplace', 'rest', 'state-daemon'],
    optionalComponents: { workflow: ['workflow'], mcp: ['mcp-daemon'], studio: ['studio'] },
  });
  assert.deepEqual(config.platformServices, {
    gateway: '@kb-labs/gateway-app',
    marketplace: '@kb-labs/marketplace-app',
    rest: '@kb-labs/rest-api-app',
    'state-daemon': '@kb-labs/core-state-daemon',
    workflow: '@kb-labs/workflow-daemon',
    'mcp-daemon': '@kb-labs/mcp-app',
    studio: '@kb-labs/studio-app',
  });
  assert.deepEqual(config.platformRequires, [...Object.keys(config.adapters), 'llm']);
  assert.ok(config.platformRequires.includes('llm'), 'the default install must include the implicit OpenAI provider');
  assert.equal(config.adapters.llm, undefined, 'llm remains selected by its adapter manifest default');
  assert.equal(config.adapterOptions.storage, undefined,
    'the filesystem adapter manifest owns the implicit per-project storage path');
  assert.equal(config.adapterOptions.analytics, undefined,
    'the SQLite analytics adapter manifest owns the implicit per-project analytics path');
  const developerConfigPath = fileURLToPath(new URL('../../../.kb/kb.config.jsonc', import.meta.url));
  const developerConfig = readPlatformReleaseConfig(developerConfigPath);
  assert.equal(developerConfig.adapterOptions.storage.baseDir, 'storage',
    'workspace development keeps its explicitly configured storage directory');
  assert.ok(developerConfig.releasePackages.exclude.includes('adapters/*'),
    'platform release discovery excludes Marketplace adapter roots');
  assert.ok(developerConfig.releasePackages.exclude.includes('plugins/*'),
    'platform release discovery excludes extension plugin roots');
  assert.ok(developerConfig.releasePackages.exclude.includes('plugins/fixtures/*'),
    'platform release discovery excludes nested plugin fixture packages');
  const productionConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
  assert.deepEqual(developerConfig.releasePackages.include, releaseFlowRoots({ configPath: productionConfigPath, flow: 'platform' }),
    'plan, build, stage, and sealer consume one generated production package closure');
  for (const slot of Object.keys(config.adapters)) {
    assert.equal(typeof config.adapters[slot], 'string', `${slot} must have a fresh-install binding`);
    assert.ok(config.platformRequires.includes(slot), `${slot} must be required in the release index`);
  }
  assert.equal(config.adapters.documentDatabase, '@kb-labs/adapters-sqlite');
  assert.equal(config.adapters.eventBus, '@kb-labs/adapters-eventbus-cache');
  assert.equal(config.adapters.kvStore, '@kb-labs/adapters-sqlite/kv');
  assert.equal(config.adapterOptions.documentDatabase.filename, 'database/kb.sqlite');
  assert.equal(config.adapterOptions.kvStore.filename, 'database/kb.sqlite');
});

test('platform artifact scope keeps shared closure and fails closed on Marketplace packages', () => {
  assert.doesNotThrow(() => validatePlatformArtifactScope({
    stagedPackageNames: ['@kb-labs/core-runtime', '@kb-labs/shared-http'],
    expectedPackageNames: new Set(['@kb-labs/core-runtime', '@kb-labs/shared-http']),
    artifactKinds: new Map(),
  }));

  for (const [packageName, kind] of [
    ['@kb-labs/adapters-fs', 'adapter'],
    ['@kb-labs/commit', 'plugin'],
  ]) {
    assert.throws(() => validatePlatformArtifactScope({
      stagedPackageNames: ['@kb-labs/core-runtime', packageName],
      expectedPackageNames: new Set(['@kb-labs/core-runtime']),
      artifactKinds: new Map([[packageName, kind]]),
    }), new RegExp(`${kind}.*${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*Marketplace`, 'i'));
  }

  assert.throws(() => validatePlatformArtifactScope({
    stagedPackageNames: ['@kb-labs/core-runtime', '@kb-labs/shared-http'],
    expectedPackageNames: new Set(['@kb-labs/core-runtime']),
    artifactKinds: new Map(),
  }), /package @kb-labs\/shared-http is outside the platform dependency closure/i);
});

test('Marketplace source override is validated and becomes the sealed registry source', () => {
  assert.deepEqual(configuredMarketplaceSources([{ kind: 'npm', url: 'https://registry.npmjs.org' }], 'http://verdaccio:4873/'), [
    { kind: 'npm', url: 'http://verdaccio:4873' },
  ]);
  for (const invalid of ['relative/path', 'file:///tmp/registry', 'https://user:pass@example.test', 'https://example.test/?token=x']) {
    assert.throws(() => configuredMarketplaceSources([], invalid), /marketplace source override/);
  }
});

test('the workspace install defaults to the KB Labs Marketplace registry', () => {
  const developerConfigPath = fileURLToPath(new URL('../../../.kb/kb.config.jsonc', import.meta.url));
  const developerConfig = readPlatformReleaseConfig(developerConfigPath);
  assert.deepEqual(developerConfig.marketplaceSources, [{ kind: 'npm', url: 'https://npm.kblabs.ru' }]);
});

// case: S-375.6
test('Verdaccio keeps npmjs as the external uplink and serves KB Labs packages locally', () => {
  const verdaccioPath = fileURLToPath(new URL('../../../e2e/verdaccio/config.yaml', import.meta.url));
  const config = readFileSync(verdaccioPath, 'utf8');
  assert.match(config, /uplinks:\s*\n\s+npmjs:\s*\n\s+url: https:\/\/registry\.npmjs\.org/);
  const kbLabsRule = config.match(/^  '@kb-labs\/\*':\n((?:    .*\n)+)/m)?.[1];
  assert.ok(kbLabsRule, 'the KB Labs scope has a dedicated local registry rule');
  assert.doesNotMatch(kbLabsRule, /^    proxy:/m, 'KB Labs packages must not fall through to npmjs');
  assert.match(config, /^  '\*\*':\n(?:    .*\n)*?    proxy: npmjs/m,
    'external package requests continue through the npmjs uplink');
});
