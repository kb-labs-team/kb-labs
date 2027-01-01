import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { build, loadEntity } from '@kb-labs/scaffold-core';
import { resolveTemplatesRoot } from './scaffold.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('scaffold template resolution', () => {
  it('finds templates beside the package when the CLI is bundled at dist/index.js', async () => {
    const packageRoot = await mkdtemp(join(tmpdir(), 'kb-scaffold-bundle-'));
    roots.push(packageRoot);
    const modulePath = join(packageRoot, 'dist', 'index.js');
    const templatesRoot = join(packageRoot, 'templates');
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    await mkdir(join(templatesRoot, 'plugin'), { recursive: true });
    await writeFile(join(templatesRoot, 'plugin', 'entity.yaml'), 'id: plugin\n');

    await expect(resolveTemplatesRoot(pathToFileURL(modulePath).href)).resolves.toBe(templatesRoot);
  });

  // case: S-003.12
  it.each([['base', 'cli'], ['base', 'cli', 'studio']])(
    'declares the SDK for development and as a peer without runtime platform dependencies (%s, %s, %s)',
    async (...blocks) => {
      const entity = await loadEntity(fileURLToPath(new URL('../../templates', import.meta.url)), 'plugin');
      const result = await build({
        entity, selectedBlockIds: blocks,
        context: {
          name: 'demo', scope: '@kb-labs', mode: 'standalone', blocks,
          vars: { description: 'Demo plugin', license: 'MIT', mode: 'standalone' },
          versions: { sdkSpec: '^1.0.0', devkitSpec: '^1.0.0' },
        },
      });
      const pkg = JSON.parse(result.files.find(f => f.path === 'package.json')!.contents);
      expect(pkg.peerDependencies['@kb-labs/sdk']).toBe('^1.0.0');
      expect(pkg.devDependencies['@kb-labs/sdk']).toBe('^1.0.0');
      expect(Object.keys(pkg.dependencies ?? {}).filter(key => key.startsWith('@kb-labs/'))).toEqual([]);
    },
  );

  // case: S-003.12
  it('renders the verification command without Studio', async () => {
    const templatesRoot = join(fileURLToPath(new URL('../../templates', import.meta.url)));
    const entity = await loadEntity(templatesRoot, 'plugin');
    const result = await build({
      entity,
      selectedBlockIds: ['base', 'cli'],
      context: {
        name: 'demo', scope: '@kb-labs',
        vars: { description: 'Demo plugin', license: 'MIT', mode: 'standalone' },
        blocks: ['base', 'cli'], mode: 'standalone',
        versions: { sdkSpec: '^1.0.0', devkitSpec: '^1.0.0' },
      },
    });
    const pkg = JSON.parse(result.files.find(f => f.path === 'package.json')!.contents);
    expect(pkg.scripts.verify).toBe('npm run type-check && vitest run --maxWorkers=1 && npm run build && node scripts/verify-build.mjs');
    expect(pkg.devDependencies.vitest).toBe('^3.2.6 || ^4.1.11');
    expect(pkg.scripts.build).toBe('tsup');
    expect(pkg.devDependencies.jsdom).toBeUndefined();
    expect(pkg.devDependencies['@testing-library/react']).toBeUndefined();
    expect(result.files.find(f => f.path === 'README.md')?.contents).toContain('npm install\nnpm run verify');
  });

  // case: S-003.12
  it('includes JSON imports and UI test dependencies for standalone Studio', async () => {
    const entity = await loadEntity(fileURLToPath(new URL('../../templates', import.meta.url)), 'plugin');
    const result = await build({
      entity, selectedBlockIds: ['base', 'studio'],
      context: {
        name: 'demo', scope: '@kb-labs', mode: 'standalone', blocks: ['base', 'studio'],
        vars: { description: 'Demo plugin', license: 'MIT', mode: 'standalone' },
        versions: { sdkSpec: '^1.0.0', devkitSpec: '^1.0.0' },
      },
    });
    const read = (file: string) => JSON.parse(result.files.find(f => f.path === file)!.contents);
    expect(read('tsconfig.json').compilerOptions.resolveJsonModule).toBe(true);
    expect(read('package.json').devDependencies).toMatchObject({
      '@testing-library/react': expect.any(String), '@testing-library/dom': expect.any(String), jsdom: expect.any(String),
    });
  });

  // case: S-003.12
  it('renders the plugin studio block with canonical UI Kit primitives', async () => {
    const templatesRoot = join(fileURLToPath(new URL('../../templates', import.meta.url)));
    const entity = await loadEntity(templatesRoot, 'plugin');
    const result = await build({
      entity,
      selectedBlockIds: ['base', 'cli', 'studio'],
      context: {
        name: 'demo',
        scope: '@kb-labs',
        vars: { description: 'Demo plugin', license: 'MIT', mode: 'in-workspace' },
        blocks: ['base', 'cli', 'studio'],
        mode: 'in-workspace',
        versions: { sdkSpec: 'workspace:*', devkitSpec: 'workspace:*' },
      },
    });

    const paths = result.files.map((f) => f.path);
    expect(paths).toContain('rspack.studio.config.mjs');
    expect(paths).toContain('src/studio/pages/OverviewPage.tsx');
    expect(paths).toContain('src/studio/pages/OverviewPage.module.css');

    const tsupConfig = result.files.find((f) => f.path === 'tsup.config.ts')!.contents;
    expect(tsupConfig).toContain("import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';");
    expect(tsupConfig).toContain("'!src/studio/**'");

    const pkgJson = JSON.parse(result.files.find((f) => f.path === 'package.json')!.contents);
    const check = result.files.find(f => f.path === 'scripts/verify-build.mjs')!.contents;
    const cwd = await mkdtemp(join(tmpdir(), 'scaffold-output-'));
    roots.push(cwd);
    await writeFile(join(cwd, 'check.mjs'), check);
    await writeFile(join(cwd, 'package.json'), JSON.stringify(pkgJson));
    const verify = () => execFileSync(process.execPath, ['check.mjs'], { cwd, stdio: 'pipe' });
    expect(verify).toThrow(/manifest.json/);
    await mkdir(join(cwd, 'dist/widgets'), { recursive: true });
    const output = join(cwd, 'dist/manifest.json');
    const remote = join(cwd, 'dist/widgets/remoteEntry.js');
    const manifestData = { schema: 'kb.plugin/3', version: pkgJson.version, id: pkgJson.name };
    await writeFile(output, JSON.stringify({ ...manifestData, id: 'another' }));
    expect(verify).toThrow(/manifest.json/);
    await writeFile(output, JSON.stringify(manifestData));
    expect(verify).toThrow(/remoteEntry.js/);
    await writeFile(remote, '');
    expect(verify).toThrow(/remoteEntry.js/);
    await writeFile(remote, 'export {};');
    expect(verify).not.toThrow();
    expect(pkgJson.devDependencies.vitest).toBe('^4.1.11');
    expect(pkgJson.scripts['build:studio']).toContain('rspack');
    expect(pkgJson.scripts.build).toContain('build:studio');
    expect(pkgJson.scripts.verify).toBe('npm run type-check && vitest run --maxWorkers=1 && npm run build && node scripts/verify-build.mjs');
    expect(result.files.find(f => f.path === 'README.md')?.contents).toContain('npm run verify');

    const tsconfig = result.files.find((f) => f.path === 'tsconfig.json')!.contents;
    expect(tsconfig).toContain('"jsx": "react-jsx"');

    const manifest = result.files.find((f) => f.path === 'src/manifest.ts')!.contents;
    expect(manifest).toContain('"remoteName": "demoPlugin"');
    expect(manifest).toContain('"./OverviewPage"');

    const page = result.files.find((f) => f.path === 'src/studio/pages/OverviewPage.tsx')!.contents;
    expect(page).toContain('UIPageHeader');
    expect(page).toContain('UIMetricStrip');
    expect(page).toContain('UIKeyValueList');
    expect(page).toContain('UIStatusBadge');
    expect(page).toContain('useAsyncAction');
    expect(page).not.toContain("from 'antd");
  });

  it('generates a valid test import and build config for standalone plugins', async () => {
    const templatesRoot = join(fileURLToPath(new URL('../../templates', import.meta.url)));
    const entity = await loadEntity(templatesRoot, 'plugin');
    const result = await build({
      entity,
      selectedBlockIds: ['base', 'cli'],
      context: {
        name: 'demo',
        scope: '@alice',
        vars: { description: 'Demo plugin', license: 'MIT', mode: 'standalone' },
        blocks: ['base', 'cli'],
        mode: 'standalone',
        versions: { sdk: '2.0.0', devkit: '2.0.0' },
      },
    });

    const helloTest = result.files.find((f) => f.path === 'src/core/tests/hello.test.ts')!.contents;
    expect(helloTest).toContain("from '../hello.js'");
    expect(helloTest).not.toContain("from '../src/hello.js'");

    const tsupConfig = result.files.find((f) => f.path === 'tsup.config.ts')!.contents;
    expect(tsupConfig).toContain("import { defineConfig } from 'tsup';");
    expect(tsupConfig).toContain("import nodePreset from '@kb-labs/devkit/tsup/node';");
    expect(tsupConfig).toContain('...nodePreset,');
    expect(tsupConfig).toContain("tsconfig: 'tsconfig.json'");
    expect(tsupConfig).toContain("'!src/**/*.test.ts'");
    expect(tsupConfig).toContain('dts: { resolve: true }');
    expect(tsupConfig).not.toContain('createNodeConfig');
    expect(tsupConfig).not.toContain('@kb-labs/devkit/tsup/plugin');
    expect(tsupConfig).not.toContain('external:');
  });

  it('uses the default nodePreset export for standalone adapter build config', async () => {
    const templatesRoot = join(fileURLToPath(new URL('../../templates', import.meta.url)));
    const entity = await loadEntity(templatesRoot, 'adapter');
    const result = await build({
      entity,
      selectedBlockIds: ['base', 'provider-example'],
      context: {
        name: 'my-llm',
        scope: '@alice',
        vars: { description: 'Demo adapter', license: 'MIT', mode: 'standalone' },
        blocks: ['base', 'provider-example'],
        mode: 'standalone',
        versions: { sdk: '2.0.0', devkit: '2.0.0' },
      },
    });

    const tsupConfig = result.files.find((f) => f.path === 'tsup.config.ts')!.contents;
    expect(tsupConfig).toContain("import { defineConfig } from 'tsup';");
    expect(tsupConfig).toContain("import nodePreset from '@kb-labs/devkit/tsup/node';");
    expect(tsupConfig).toContain('...nodePreset,');
    expect(tsupConfig).toContain("tsconfig: 'tsconfig.json'");
    expect(tsupConfig).toContain("entry: ['src/index.ts', 'src/manifest.ts']");
    expect(tsupConfig).toContain('dts: { resolve: true }');
    expect(tsupConfig).not.toContain('createNodeConfig');
    expect(tsupConfig).not.toContain('@kb-labs/devkit/tsup/plugin');
    expect(tsupConfig).not.toContain('external:');

    const pkgJson = JSON.parse(result.files.find((f) => f.path === 'package.json')!.contents);
    expect(pkgJson.devDependencies['@types/node']).toBe('^24.0.0');
  });
});
