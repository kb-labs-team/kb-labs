import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredMarketplaceSources, readPlatformReleaseConfig, validatePlatformArtifactScope } from './platform-release-config.mjs';
import { releaseFlowRoots } from './release-flow-roots.mjs';

const DEFAULT_MARKETPLACE_SOURCES = [
  {
    kind: 'registry',
    url: 'https://api.kblabs.ru/api/v1/registry',
    signingPublicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAc6RfAt8enkIaGnnfnYmzI8NnhEVnFU4lIXnzrT5IpFM=\n-----END PUBLIC KEY-----\n',
  },
  { kind: 'npm', url: 'https://registry.npmjs.org' },
];

// case: S-285.24
test('the platform release config binds every persistent built-in used by a fresh install', () => {
  const releaseConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
  const config = readPlatformReleaseConfig(releaseConfigPath);
  assert.deepEqual(config.marketplaceSources, DEFAULT_MARKETPLACE_SOURCES);
  assert.deepEqual(config.marketplacePlugins, [
    '@kb-labs/mind', '@kb-labs/agents', '@kb-labs/commit',
    '@kb-labs/release', '@kb-labs/ops', '@kb-labs/analytics', '@kb-labs/workflow-studio', '@kb-labs/quality',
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
  assert.deepEqual(config.platformRequires, [...new Set([...Object.keys(config.adapters), 'llm', 'embeddings'])]);
  assert.ok(config.platformRequires.includes('llm'), 'the default install must include the implicit OpenAI LLM provider');
  assert.ok(config.platformRequires.includes('embeddings'), 'the default install must include the implicit OpenAI embeddings provider');
  assert.equal(config.adapters.llm, undefined, 'llm remains selected by its adapter manifest default');
  assert.equal(
    config.adapters.embeddings,
    '@kb-labs/adapters-openai/embeddings',
    'embeddings pins its subpath export so kb-create render preserves it instead of instantiating OpenAILLM',
  );
  assert.equal(config.adapterOptions.storage, undefined,
    'the filesystem adapter manifest owns the implicit per-project storage path');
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

test('Marketplace source override is validated and respects explicit source modes', () => {
  assert.deepEqual(configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, undefined), DEFAULT_MARKETPLACE_SOURCES);
  assert.deepEqual(configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, undefined, 'preserve'), DEFAULT_MARKETPLACE_SOURCES);
  assert.deepEqual(configuredMarketplaceSources([{ kind: 'npm', url: 'https://registry.npmjs.org' }], 'http://verdaccio:4873/'), [
    { kind: 'npm', url: 'http://verdaccio:4873' },
  ]);
  assert.deepEqual(configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, 'https://npm.kblabs.ru/', 'override-npm'), [
    DEFAULT_MARKETPLACE_SOURCES[0],
    { kind: 'npm', url: 'https://npm.kblabs.ru' },
  ]);
  assert.deepEqual(configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, 'http://verdaccio:4873/', 'npm-only'), [
    { kind: 'npm', url: 'http://verdaccio:4873' },
  ]);
  assert.throws(
    () => configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, 'https://npm.kblabs.ru', 'preserve'),
    /cannot be combined/,
  );
  assert.throws(
    () => configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, undefined, 'override-npm'),
    /requires a marketplace source override URL/,
  );
  assert.throws(
    () => configuredMarketplaceSources(DEFAULT_MARKETPLACE_SOURCES, 'https://npm.kblabs.ru', 'unknown'),
    /unsupported marketplace source mode/,
  );
  assert.throws(
    () => configuredMarketplaceSources([DEFAULT_MARKETPLACE_SOURCES[0]], 'https://npm.kblabs.ru', 'override-npm'),
    /requires an existing npm entry/,
  );
  assert.throws(
    () => configuredMarketplaceSources([
      { kind: 'npm', url: 'https://registry.npmjs.org' },
      { kind: 'npm', url: 'https://npm.example.test' },
    ], 'https://npm.kblabs.ru', 'override-npm'),
    /ambiguous.*2 npm entries/,
  );
  assert.throws(
    () => configuredMarketplaceSources([
      { kind: 'npm', url: 'https://registry.npmjs.org' },
      { kind: 'npm', url: 'https://registry.npmjs.org/' },
    ], 'https://npm.kblabs.ru', 'override-npm'),
    /duplicate source identity/,
  );
  assert.throws(
    () => configuredMarketplaceSources([
      { kind: 'npm', url: 'https://api.kblabs.ru/kbrt_SUPERSECRET/token=abc' },
      { kind: 'npm', url: 'https://api.kblabs.ru/kbrt_SUPERSECRET/token=abc/' },
    ], 'https://npm.kblabs.ru', 'override-npm'),
    error => {
      assert.match(error.message, /duplicate source identity/);
      assert.doesNotMatch(error.message, /SUPERSECRET|token=abc/);
      return true;
    },
  );
  for (const invalid of ['relative/path', 'file:///tmp/registry', 'https://user:pass@example.test', 'https://example.test/?token=x', 'https://example.test/a%2fb', 'https://example.test/a%5cb', 'https://example.test/%2e%2e/x']) {
    assert.throws(() => configuredMarketplaceSources([], invalid), /marketplace source override/);
  }
});

test('the workspace install defaults to the official registry ahead of public npm', () => {
  const developerConfigPath = fileURLToPath(new URL('../../../.kb/kb.config.jsonc', import.meta.url));
  const developerConfig = readPlatformReleaseConfig(developerConfigPath);
  assert.deepEqual(developerConfig.marketplaceSources, DEFAULT_MARKETPLACE_SOURCES);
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

test('every preferInstalledDefault slot is satisfied by platform.adapters or a required marketplace defaultFor provider', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const releaseConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
  const config = readPlatformReleaseConfig(releaseConfigPath);

  const defaultsSource = readFileSync(path.join(repoRoot, 'core', 'platform', 'src', 'adapter-defaults.ts'), 'utf8');
  const requiredSlots = [];
  for (const line of defaultsSource.split('\n')) {
    const match = line.match(/^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{.*\bpreferInstalledDefault\s*:\s*true\b/);
    if (match) requiredSlots.push(match[1]);
  }
  assert.ok(requiredSlots.length > 0, 'core/platform/src/adapter-defaults.ts must declare preferInstalledDefault slots');

  const adaptersDir = path.join(repoRoot, 'adapters');
  const defaultForByPackage = new Map();
  for (const entry of readdirSync(adaptersDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const adapterRoot = path.join(adaptersDir, entry.name);
    const srcDir = path.join(adapterRoot, 'src');
    let srcFiles;
    try {
      srcFiles = readdirSync(srcDir);
    } catch {
      continue;
    }
    const slots = new Set();
    for (const file of srcFiles) {
      if (!/manifest.*\.ts$/i.test(file) || /\.(?:test|spec)\.ts$/i.test(file)) continue;
      const content = readFileSync(path.join(srcDir, file), 'utf8');
      const blockMatch = content.match(/\bdefaultFor\s*:\s*\{([^}]*)\}/s);
      if (!blockMatch) continue;
      for (const match of blockMatch[1].matchAll(/(?:^|,)\s*(['"]?)([A-Za-z_$][A-Za-z0-9_$]*)\1\s*:/g)) {
        slots.add(match[2]);
      }
    }
    if (slots.size === 0) continue;
    const pkg = JSON.parse(readFileSync(path.join(adapterRoot, 'package.json'), 'utf8'));
    if (typeof pkg.name === 'string' && pkg.name.length > 0) {
      defaultForByPackage.set(pkg.name, slots);
    }
  }

  const boundSlots = new Set(Object.keys(config.adapters));
  for (const value of Object.values(config.adapters)) {
    if (typeof value !== 'string') continue;
    const packageName = value.startsWith('@') ? value.split('/').slice(0, 2).join('/') : value;
    for (const slot of defaultForByPackage.get(packageName) ?? []) boundSlots.add(slot);
  }

  const requiredMarketplaceDefaultSlots = new Set();
  for (const packageName of config.marketplacePackages) {
    for (const slot of defaultForByPackage.get(packageName) ?? []) {
      if (config.platformRequires.includes(slot)) requiredMarketplaceDefaultSlots.add(slot);
    }
  }

  const satisfiedSlots = new Set([...boundSlots, ...requiredMarketplaceDefaultSlots]);
  const unsatisfied = requiredSlots.filter(slot => {
    if (slot === 'logs') return !(satisfiedSlots.has('logRingBuffer') && satisfiedSlots.has('logPersistence'));
    return !satisfiedSlots.has(slot);
  });

  assert.deepEqual(
    unsatisfied,
    [],
    `preferInstalledDefault slot(s) not satisfied by platform.adapters or required marketplace defaultFor providers: ${unsatisfied.join(', ')}`,
  );
});

// case: S-375.1
test('every workspace plugin package in plugins/* is explicitly classified in platform-release config', () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const releaseConfigPath = fileURLToPath(new URL('../config/platform-release.jsonc', import.meta.url));
  const config = readPlatformReleaseConfig(releaseConfigPath);

  const pluginsDir = path.join(repoRoot, 'plugins');
  const workspacePluginPackages = new Set();
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pluginsDir, entry.name, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(typeof pkg.name, 'string', `${manifestPath} must declare a package name`);
    assert.ok(pkg.name.length > 0, `${manifestPath} must declare a non-empty package name`);
    workspacePluginPackages.add(pkg.name);
  }
  const servicesDir = path.join(repoRoot, 'services');
  for (const entry of readdirSync(servicesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(servicesDir, entry.name, 'studio', 'package.json');
    if (!existsSync(manifestPath)) continue;
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!pkg.kb?.manifest) continue;
    assert.equal(typeof pkg.name, 'string', `${manifestPath} must declare a package name`);
    assert.ok(pkg.name.length > 0, `${manifestPath} must declare a non-empty package name`);
    workspacePluginPackages.add(pkg.name);
  }

  const included = new Set(config.marketplacePlugins);
  const excluded = new Set(config.marketplaceExcludedPlugins);
  const overlap = [...included].filter(name => excluded.has(name)).sort();
  assert.deepEqual(overlap, [], `plugin(s) listed in both marketplace.plugins and marketplace.excludedPlugins: ${overlap.join(', ')}`);

  const classified = new Set([...included, ...excluded]);
  const unclassified = [...workspacePluginPackages].filter(name => !classified.has(name)).sort();
  assert.deepEqual(
    unclassified,
    [],
    `unclassified workspace plugin package(s) in plugins/* — add each to marketplace.plugins or marketplace.excludedPlugins in tools/kb-create/config/platform-release.jsonc: ${unclassified.join(', ')}`,
  );

  const stale = [...classified].filter(name => !workspacePluginPackages.has(name)).sort();
  assert.deepEqual(
    stale,
    [],
    `stale plugin package(s) in tools/kb-create/config/platform-release.jsonc with no matching plugins/*/package.json: ${stale.join(', ')}`,
  );
});

test('marketplace.excludedPlugins rejects invalid entries, duplicates, and overlaps', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-release-config-'));
  try {
    const writeConfig = excludedPlugins => {
      const configPath = path.join(dir, 'platform-release.jsonc');
      const marketplace = {
        packages: ['@kb-labs/adapters-fs'],
        plugins: ['@kb-labs/mind'],
        ...(excludedPlugins === undefined ? {} : { excludedPlugins }),
      };
      writeFileSync(configPath, JSON.stringify({
        platform: { adapters: { storage: '@kb-labs/adapters-fs' } },
        marketplace,
        profiles: [{
          id: 'default',
          products: { release: { flows: { platform: { platformMembers: ['@kb-labs/cli-bin'] } } } },
        }],
      }));
      return configPath;
    };

    assert.deepEqual(readPlatformReleaseConfig(writeConfig(undefined)).marketplaceExcludedPlugins, []);
    assert.deepEqual(readPlatformReleaseConfig(writeConfig([])).marketplaceExcludedPlugins, []);
    assert.deepEqual(
      readPlatformReleaseConfig(writeConfig(['@kb-labs/qa', '@kb-labs/steward'])).marketplaceExcludedPlugins,
      ['@kb-labs/qa', '@kb-labs/steward'],
    );

    for (const [label, invalid] of [
      ['non-array', '@kb-labs/qa'],
      ['empty string', ['']],
      ['whitespace string', ['   ']],
      ['non-string', [123]],
      ['duplicate', ['@kb-labs/qa', '@kb-labs/qa']],
      ['overlap with marketplace.plugins', ['@kb-labs/mind']],
      ['overlap with marketplace.packages', ['@kb-labs/adapters-fs']],
    ]) {
      assert.throws(
        () => readPlatformReleaseConfig(writeConfig(invalid)),
        /marketplace\.excludedPlugins/,
        `expected rejection for ${label}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
