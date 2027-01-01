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
    expect(pkgJson.scripts['build:studio']).toContain('rspack');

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
