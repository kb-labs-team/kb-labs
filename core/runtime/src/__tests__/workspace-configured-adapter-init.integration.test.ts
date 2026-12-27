import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getAdapterStatusFor } from '../adapter-status.js';
import { initPlatform, resetPlatform } from '../loader.js';
import { platform } from '../container.js';
import { writeTestPlatformReceipt } from './platform-version-fixture.js';

vi.mock('../platform-version.js', () => ({ resolvePlatformVersion: async () => 'test' }));

describe('workspace development adapter initialization', () => {
  let root: string | undefined;

  afterEach(async () => {
    resetPlatform();
    vi.unstubAllEnvs();
    if (root) {await rm(root, { recursive: true, force: true });}
    root = undefined;
  });

  // case: S-179.8
  it('initializes only the configured built workspace adapter', async () => {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
    root = await mkdtemp(path.join(tmpdir(), 'kb-workspace-configured-adapter-'));
    const configuredRoot = path.join(root, 'packages', 'configured');
    const unconfiguredRoot = path.join(root, 'packages', 'unconfigured');
    const marker = path.join(root, 'unconfigured-adapter-imported');
    vi.stubEnv('KB_HOME', path.join(root, 'home'));

    await writeTestPlatformReceipt(root);
    await writeFile(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    await symlink(path.join(repo, 'tools'), path.join(root, 'tools'), 'dir');
  await writeWorkspaceAdapter(configuredRoot, '@fixture/configured-storage', 'IStorage', 'export function createAdapter() { return {}; }');
    await writeWorkspaceAdapter(unconfiguredRoot, '@fixture/unconfigured-cache', 'ICache',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'loaded'); export function createAdapter() { throw new Error('unconfigured workspace adapter was imported'); }`);

    await initPlatform({ adapters: { storage: '@fixture/configured-storage' } }, root, undefined, undefined, {
      workspaceDevelopment: true,
      workspaceRoot: root,
    });

    expect(platform.isInitialized).toBe(true);
    expect(getAdapterStatusFor('storage')).toMatchObject({
      mode: 'real',
      implementation: '@fixture/configured-storage',
    });
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

async function writeWorkspaceAdapter(packageRoot: string, name: string, role: string, entrypoint: string): Promise<void> {
  const dist = path.join(packageRoot, 'dist');
  await mkdir(dist, { recursive: true });
  const manifest = {
    schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: name, name,
    version: '1.0.0', type: 'core', implements: role, networkRequired: false,
  };
  await writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module',
    main: './dist/index.js',
    kb: { adapter: { manifest: './dist/manifest.js' } },
  }));
  await writeFile(path.join(dist, 'manifest.js'), `export const manifest = ${JSON.stringify(manifest)};`);
  await writeFile(path.join(dist, 'index.js'), `export const manifest = ${JSON.stringify(manifest)};\n${entrypoint}`);
}
