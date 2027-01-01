import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { NpmPackageSource } from '../npm-source.js';

async function createVersionedPlatformFixture(root: string): Promise<{
  platformRoot: string;
  symlinkRoot: string;
  expectedStoreDir: string;
}> {
  const platformRoot = path.join(root, 'install');
  const currentDir = path.join(platformRoot, 'current');
  const versionsDir = path.join(platformRoot, 'versions');
  const stateDir = path.join(platformRoot, 'state', 'package-manager');
  const expectedStoreDir = path.join(stateDir, 'pnpm-store');

  await fs.mkdir(versionsDir, { recursive: true });
  await fs.mkdir(path.join(currentDir, '.kb', 'v2'), { recursive: true });
  await fs.mkdir(expectedStoreDir, { recursive: true });
  await fs.writeFile(path.join(currentDir, '.kb', 'v2', 'platform-layout.json'), JSON.stringify({
    schema: 'kb.create.platform-layout/v2',
    packageManagerStateDirectories: {
      installer: { base: 'root', path: 'state/package-manager' },
    },
  }));
  await fs.writeFile(path.join(currentDir, 'package.json'), JSON.stringify({
    name: 'kb-platform',
    version: '1.0.0',
    private: true,
  }));
  await fs.writeFile(path.join(currentDir, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\nminimumReleaseAgeExclude: []\n');

  const symlinkRoot = path.join(root, 'current-link');
  await fs.symlink(currentDir, symlinkRoot);
  return { platformRoot: currentDir, symlinkRoot, expectedStoreDir };
}

async function writePnpmShim(dir: string, logFile: string, pkgName: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const shim = path.join(dir, 'pnpm');
  await fs.writeFile(shim, [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");`,
    'if (args[0] === "add") {',
    `  fs.mkdirSync(path.join("node_modules", ${JSON.stringify(pkgName)}), { recursive: true });`,
    `  fs.writeFileSync(path.join("node_modules", ${JSON.stringify(pkgName)}, "package.json"), JSON.stringify({ name: ${JSON.stringify(pkgName)}, version: "1.0.0" }));`,
    '}',
    'process.exit(0);',
    '',
  ].join('\n'), { mode: 0o755 });
  return shim;
}

describe('NpmPackageSource platform storeDir and pnpm fallback', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  // case: S-292.1
  it('canonicalizes symlinked roots and resolves managed storeDir for plugin installs too', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-npm-store-symlink-'));
    tempDirs.push(root);
    const { platformRoot, symlinkRoot, expectedStoreDir } = await createVersionedPlatformFixture(root);
    const binDir = path.join(root, 'bin');
    const logFile = path.join(root, 'pnpm-args.log');
    await writePnpmShim(binDir, logFile, '@kb-labs/test-plugin');
    vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);

    const source = new NpmPackageSource({
      registryUrl: 'https://registry.test/',
      platformRoot,
    });

    await source.install({
      id: '@kb-labs/test-plugin',
      version: '1.0.0',
      integrity: '',
      source: 'marketplace',
      primaryKind: 'plugin',
    }, symlinkRoot);

    const logged = await fs.readFile(logFile, 'utf8');
    const canonicalExpectedStore = path.join(
      await fs.realpath(path.dirname(path.dirname(expectedStoreDir))),
      'package-manager',
      'pnpm-store',
    );
    expect(logged).toContain(`--store-dir=${canonicalExpectedStore}`);
  });

  // case: S-198.5, S-198.6
  it('falls back to PNPM_HOME executable when pnpm is missing from PATH', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-npm-pnpm-fallback-'));
    tempDirs.push(root);
    const { platformRoot } = await createVersionedPlatformFixture(root);
    const pnpmHome = path.join(root, 'pnpm-home');
    const logFile = path.join(root, 'fallback-args.log');
    await writePnpmShim(pnpmHome, logFile, '@kb-labs/test-plugin');
    vi.stubEnv('PATH', path.join(root, 'empty-path'));
    vi.stubEnv('PNPM_HOME', pnpmHome);

    const source = new NpmPackageSource({
      registryUrl: 'https://registry.test/',
      platformRoot,
    });

    await source.install({
      id: '@kb-labs/test-plugin',
      version: '1.0.0',
      integrity: '',
      source: 'marketplace',
      primaryKind: 'plugin',
    }, platformRoot);

    const logged = await fs.readFile(logFile, 'utf8');
    expect(logged).toContain('add @kb-labs/test-plugin@1.0.0');
  });
});
