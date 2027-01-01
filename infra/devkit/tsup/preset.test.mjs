import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNodeConfig } from './node.js';
import { createPluginConfig } from './plugin.js';

function withTempPackage(files, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-devkit-tsup-'));
  const previousCwd = process.cwd();
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    process.chdir(dir);
    return fn(dir);
  } finally {
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function isExternalized(externalList, specifier) {
  return externalList.some((entry) => {
    if (entry instanceof RegExp) return entry.test(specifier);
    return entry === specifier;
  });
}

test('createNodeConfig merges caller external additively without dropping @kb-labs/* or package deps', () => {
  withTempPackage(
    {
      'package.json': JSON.stringify({
        name: '@kb-labs/sample-node',
        dependencies: { zod: '^4.0.0' },
        peerDependencies: { '@kb-labs/sdk': 'workspace:*' },
      }),
      'src/index.ts': 'export const ok = true;\n',
    },
    () => {
      const config = createNodeConfig({
        external: ['react', 'react', /^custom-ext\//],
      });

      assert.ok(Array.isArray(config.external));
      assert.equal(isExternalized(config.external, '@kb-labs/sdk'), true);
      assert.equal(isExternalized(config.external, '@kb-labs/sdk/adapters'), true);
      assert.equal(isExternalized(config.external, '@kb-labs/any-internal-pkg'), true);
      assert.equal(isExternalized(config.external, 'zod'), true);
      assert.equal(isExternalized(config.external, 'react'), true);
      assert.equal(isExternalized(config.external, 'custom-ext/sub'), true);
      assert.equal(config.external.filter((item) => item === 'react').length, 1);
      assert.deepEqual(config.dts, { resolve: false });
      assert.equal(typeof config.onSuccess, 'function');
    },
  );
});

test('createNodeConfig composes onSuccess with emitManifestJson instead of dropping it', async () => {
  await withTempPackage(
    {
      'package.json': JSON.stringify({
        name: '@kb-labs/sample-hook',
        kb: { manifest: './dist/manifest.js' },
      }),
      'src/index.ts': 'export {};\n',
      'src/manifest.ts': 'export default { id: "demo" };\n',
      'dist/manifest.js': 'export default { id: "demo" };\n',
    },
    async () => {
      let called = false;
      const config = createNodeConfig({
        onSuccess: async () => {
          called = true;
        },
      });
      assert.equal(typeof config.onSuccess, 'function');
      const prevExitCode = process.exitCode;
      try {
        await config.onSuccess();
      } finally {
        process.exitCode = prevExitCode;
      }
      assert.equal(called, true);
    },
  );
});

test('createPluginConfig scopes dts.entry to published exports + manifest and auto-selects tsconfig', () => {
  withTempPackage(
    {
      'package.json': JSON.stringify({
        name: '@kb-labs/sample-plugin',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './contracts': { types: './dist/contracts/index.d.ts', import: './dist/contracts/index.js' },
        },
        kb: { manifest: './dist/manifest.js' },
      }),
      'tsconfig.build.json': '{}',
      'src/index.ts': 'export const a = 1;\n',
      'src/contracts/index.ts': 'export interface C {}\n',
      'src/manifest.ts': 'export default {};\n',
      'src/cli/commands/run.ts': 'export {};\n',
    },
    () => {
      const config = createPluginConfig({
        entry: ['src/**/*.ts', 'src/cli/commands/**/*.ts'],
        external: ['react', 'react-dom'],
      });

      assert.equal(config.tsconfig, 'tsconfig.build.json');
      assert.deepEqual(config.entry, ['src/**/*.ts', 'src/cli/commands/**/*.ts']);
      assert.deepEqual(config.dts, {
        resolve: false,
        entry: ['src/index.ts', 'src/contracts/index.ts', 'src/manifest.ts'],
      });
      assert.equal(isExternalized(config.external, '@kb-labs/sdk'), true);
      assert.equal(isExternalized(config.external, '@kb-labs/sdk/adapters'), true);
      assert.equal(isExternalized(config.external, 'react'), true);
      assert.equal(isExternalized(config.external, 'react-dom'), true);
      assert.equal(typeof config.onSuccess, 'function');
    },
  );

  withTempPackage(
    {
      'package.json': JSON.stringify({
        name: '@kb-labs/standalone-plugin',
        exports: { '.': './dist/index.js' },
      }),
      'tsconfig.json': '{}',
      'src/index.ts': 'export const b = 2;\n',
    },
    () => {
      const config = createPluginConfig({ dts: { resolve: true } });
      assert.equal(config.tsconfig, 'tsconfig.json');
      assert.deepEqual(config.dts, {
        resolve: true,
        entry: ['src/index.ts'],
      });
      assert.equal(isExternalized(config.external, '@kb-labs/sdk'), true);
    },
  );
});

test('package exports expose ./tsup/plugin and ./tsup/node presets used by scaffold templates', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  for (const subpath of ['./tsup/plugin', './tsup/plugin.js', './tsup/node', './tsup/node.js']) {
    assert.ok(pkg.exports[subpath], `missing export for ${subpath}`);
  }
  const pluginMod = await import('@kb-labs/devkit/tsup/plugin');
  const nodeMod = await import('@kb-labs/devkit/tsup/node');
  assert.equal(typeof pluginMod.createPluginConfig, 'function');
  assert.equal(typeof nodeMod.createNodeConfig, 'function');
});
