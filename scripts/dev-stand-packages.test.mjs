import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  CORE_STAND_PACKAGES,
  collectAdapterPackages,
  collectLocalMarketplacePlugins,
  discoverWorkspacePackages,
  normalizeKbPackageName,
  parseJsonc,
  resolveDevStandPackages,
} from './dev-stand-packages.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./dev-stand-packages.mjs', import.meta.url));

function makeFixtureRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-stand-packages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relPath, content) {
  const fullPath = join(root, relPath);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function writePackage(root, relDir, name) {
  writeFile(root, `${relDir}/package.json`, JSON.stringify({ name }, null, 2));
}

function createMinimalWorkspace(root) {
  writeFile(
    root,
    'pnpm-workspace.yaml',
    [
      'packages:',
      '  - services/*/*',
      '  - studio/*',
      '  - cli/*',
      '  - adapters/*',
      '  - plugins/*',
      "  - '!plugins/fixtures/*'",
      '',
    ].join('\n'),
  );
  writePackage(root, 'services/host/app', '@kb-labs/host-app');
  writePackage(root, 'studio/app', '@kb-labs/studio-app');
  writePackage(root, 'cli/bin', '@kb-labs/cli-bin');
}

test('returns core stand packages by default when config and lock are absent', (t) => {
  const root = makeFixtureRoot(t);
  createMinimalWorkspace(root);

  assert.deepEqual(resolveDevStandPackages(root), [...CORE_STAND_PACKAGES].sort());
});

test('parses JSONC comments and trailing commas without corrupting URLs or strings', () => {
  const parsed = parseJsonc(`
    {
      // Top-level line comment
      "platform": {
        "adapters": {
          "llm": "@kb-labs/adapters-vibeproxy", // inline comment
          /* block comment with "quotes" */
          "storage": "@kb-labs/adapters-fs",
        },
        "adapterOptions": {
          "llm": {
            "baseURL": "https://api.example.com/v1//not-a-comment",
            "note": "keep /* literal */ markers",
          },
        },
      },
    }
  `);

  assert.equal(parsed.platform.adapterOptions.llm.baseURL, 'https://api.example.com/v1//not-a-comment');
  assert.equal(parsed.platform.adapterOptions.llm.note, 'keep /* literal */ markers');
  assert.deepEqual(parsed.platform.adapters, {
    llm: '@kb-labs/adapters-vibeproxy',
    storage: '@kb-labs/adapters-fs',
  });
});

test('normalizes @kb-labs/* adapter package names and drops subpath exports', () => {
  assert.equal(normalizeKbPackageName('@kb-labs/adapters-sqlite/kv'), '@kb-labs/adapters-sqlite');
  assert.equal(normalizeKbPackageName('@kb-labs/adapters-fs'), '@kb-labs/adapters-fs');
  assert.equal(normalizeKbPackageName('external-adapter'), null);
  assert.equal(normalizeKbPackageName('@other/adapter'), null);
  assert.equal(normalizeKbPackageName('@kb-labs/'), null);
  assert.equal(normalizeKbPackageName(null), null);
});

test('collects string and array @kb-labs/* adapters while ignoring null and non-kb values', () => {
  const adapters = collectAdapterPackages({
    platform: {
      adapters: {
        llm: '@kb-labs/adapters-vibeproxy',
        kvStore: '@kb-labs/adapters-sqlite/kv',
        fallbacks: ['@kb-labs/adapters-openai', 'some-third-party-pkg', null, '@kb-labs/adapters-fs'],
        cache: null,
        disabled: false,
        custom: 'https://registry.npmjs.org/not-a-package',
      },
    },
  });

  assert.deepEqual(
    adapters.sort(),
    [
      '@kb-labs/adapters-fs',
      '@kb-labs/adapters-openai',
      '@kb-labs/adapters-sqlite',
      '@kb-labs/adapters-vibeproxy',
    ],
  );
});

test('collects only enabled local marketplace plugins', (t) => {
  const root = makeFixtureRoot(t);
  writePackage(root, 'plugins/alpha', '@kb-labs/alpha');
  writePackage(root, 'plugins/disabled', '@kb-labs/disabled');
  writePackage(root, 'plugins/remote', '@kb-labs/remote');

  const plugins = collectLocalMarketplacePlugins(root, {
    plugins: {
      '@kb-labs/alpha': { link: './plugins/alpha', enabled: true, source: 'local' },
      '@kb-labs/disabled': { link: './plugins/disabled', enabled: false, source: 'local' },
      '@kb-labs/remote': { link: './plugins/remote', enabled: true, source: 'npm' },
      '@kb-labs/missing': { link: './plugins/does-not-exist', enabled: true, source: 'local' },
      '@kb-labs/escape': { link: '../outside', enabled: true, source: 'local' },
    },
  });

  assert.deepEqual(plugins, ['@kb-labs/alpha']);
});

test('respects pnpm-workspace.yaml exclusions and ignores missing workspace packages', (t) => {
  const root = makeFixtureRoot(t);
  createMinimalWorkspace(root);
  writePackage(root, 'adapters/fs', '@kb-labs/adapters-fs');
  writePackage(root, 'plugins/ops', '@kb-labs/ops');
  writePackage(root, 'plugins/fixtures/demo', '@kb-labs/fixture-demo');

  const discovered = discoverWorkspacePackages(root);
  assert.equal(discovered.has('@kb-labs/ops'), true);
  assert.equal(discovered.has('@kb-labs/fixture-demo'), false);

  writeFile(
    root,
    '.kb/kb.config.jsonc',
    `{
      "platform": {
        "adapters": {
          // URL inside comment and trailing comma
          "storage": "@kb-labs/adapters-fs",
          "ghost": "@kb-labs/adapters-does-not-exist",
          "multi": ["@kb-labs/adapters-fs", "@kb-labs/adapters-missing", null],
        },
        "adapterOptions": {
          "registry": "https://registry.example.com"
        }
      }
    }`,
  );
  writeFile(
    root,
    '.kb/marketplace.lock',
    JSON.stringify({
      plugins: {
        '@kb-labs/ops': { link: './plugins/ops', enabled: true, source: 'local' },
        '@kb-labs/fixture-demo': { link: './plugins/fixtures/demo', enabled: true, source: 'local' },
      },
    }),
  );

  assert.deepEqual(resolveDevStandPackages(root), [
    '@kb-labs/adapters-fs',
    '@kb-labs/cli-bin',
    '@kb-labs/host-app',
    '@kb-labs/ops',
    '@kb-labs/studio-app',
  ]);
});

test('CLI prints deterministic comma-separated package list', (t) => {
  const root = makeFixtureRoot(t);
  createMinimalWorkspace(root);
  writePackage(root, 'adapters/zeta', '@kb-labs/adapters-zeta');
  writePackage(root, 'plugins/beta', '@kb-labs/beta');

  writeFile(
    root,
    '.kb/kb.config.json',
    JSON.stringify({
      platform: {
        adapters: {
          z: '@kb-labs/adapters-zeta',
          dup: ['@kb-labs/adapters-zeta', '@kb-labs/cli-bin'],
        },
      },
    }),
  );
  writeFile(
    root,
    '.kb/marketplace.lock',
    JSON.stringify({
      plugins: {
        '@kb-labs/beta': { link: './plugins/beta', enabled: true, source: 'local' },
      },
    }),
  );

  const output = execFileSync(process.execPath, [SCRIPT_PATH, '--root', root], {
    encoding: 'utf8',
  });
  assert.equal(
    output,
    '@kb-labs/adapters-zeta,@kb-labs/beta,@kb-labs/cli-bin,@kb-labs/host-app,@kb-labs/studio-app\n',
  );
});

// case: S-404.1
test('merges adapters declared in .kb/kb.config.local.jsonc over base config', (t) => {
  const root = makeFixtureRoot(t);
  createMinimalWorkspace(root);
  writePackage(root, 'adapters/base', '@kb-labs/adapters-base');
  writePackage(root, 'adapters/local', '@kb-labs/adapters-local');

  writeFile(
    root,
    '.kb/kb.config.jsonc',
    JSON.stringify({
      platform: {
        adapters: {
          storage: '@kb-labs/adapters-base',
        },
      },
    }),
  );
  writeFile(
    root,
    '.kb/kb.config.local.jsonc',
    `{
      // Local adapter override
      "platform": {
        "adapters": {
          "llm": "@kb-labs/adapters-local",
        },
      },
    }`,
  );

  assert.deepEqual(resolveDevStandPackages(root), [
    '@kb-labs/adapters-base',
    '@kb-labs/adapters-local',
    '@kb-labs/cli-bin',
    '@kb-labs/host-app',
    '@kb-labs/studio-app',
  ]);
});

// case: S-345.1, S-345.8
test('includes unconfigured workspace adapters declaring defaultFor in manifest sources', (t) => {
  const root = makeFixtureRoot(t);
  createMinimalWorkspace(root);
  writePackage(root, 'adapters/default-embeddings', '@kb-labs/adapters-default-embeddings');
  writeFile(
    root,
    'adapters/default-embeddings/src/manifest.ts',
    `export const manifest = { defaultFor: { embeddings: ['embeddings'] } };\n`,
  );
  writePackage(root, 'adapters/non-default', '@kb-labs/adapters-non-default');
  writeFile(
    root,
    'adapters/non-default/src/manifest.ts',
    `export const manifest = { id: 'non-default' };\n`,
  );
  writePackage(root, 'adapters/empty-default', '@kb-labs/adapters-empty-default');
  writeFile(
    root,
    'adapters/empty-default/src/manifest.ts',
    `export const manifest = { defaultFor: {} };\n`,
  );
  writePackage(root, 'adapters/test-only', '@kb-labs/adapters-test-only');
  writeFile(
    root,
    'adapters/test-only/src/manifest.test.ts',
    `export const fixture = { defaultFor: { cache: [] } };\n`,
  );

  assert.deepEqual(resolveDevStandPackages(root), [
    '@kb-labs/adapters-default-embeddings',
    '@kb-labs/cli-bin',
    '@kb-labs/host-app',
    '@kb-labs/studio-app',
  ]);
});

// case: S-345.1, S-345.8
test('real workspace stand closure includes catalogue default embeddings and vectorStore adapters', () => {
  const packages = resolveDevStandPackages();
  assert.ok(packages.includes('@kb-labs/adapters-openai'), 'expected @kb-labs/adapters-openai in stand closure');
  assert.ok(packages.includes('@kb-labs/adapters-sqlite'), 'expected @kb-labs/adapters-sqlite in stand closure');
});
