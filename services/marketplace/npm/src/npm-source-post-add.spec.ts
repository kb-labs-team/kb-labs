import { afterEach, describe, expect, it, vi } from 'vitest';

const cryptoFailure = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: (...args: Parameters<typeof actual.createHash>) => {
      if (cryptoFailure.error) { throw cryptoFailure.error; }
      return actual.createHash(...args);
    },
  };
});

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { NpmPackageSource } from './npm-source.js';

describe('NpmPackageSource post-add diagnostics', () => {
  afterEach(async () => {
    cryptoFailure.error = undefined;
    vi.unstubAllEnvs();
  });

  // case: S-054.26
  it('preserves the post-add content-hash stage and errno when offline reconciliation fails', async () => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'kb-marketplace-post-add-hash-'));
    try {
      await fs.mkdir(path.join(root, 'home'), { recursive: true });
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'post-add-fixture', version: '1.0.0', packageManager: 'pnpm@11.4.0',
      }));
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\nminimumReleaseAgeExclude: []\n');
      const binDirectory = path.join(root, 'bin');
      await fs.mkdir(binDirectory, { recursive: true });
      const pnpmShim = path.join(binDirectory, 'pnpm');
      await fs.writeFile(pnpmShim, [
        '#!/bin/sh',
        'if [ "$1" = "add" ]; then',
        '  mkdir -p node_modules/@kb-labs/test-adapter',
        '  printf "%s\\n" \'{"name":"@kb-labs/test-adapter","version":"1.0.0"}\' > node_modules/@kb-labs/test-adapter/package.json',
        '  exit 0',
        'fi',
        'printf "%s\\n" "ERR_PNPM_NO_OFFLINE_META: repair-secret /private/path" >&2',
        'exit 1',
        '',
      ].join('\n'), { mode: 0o700 });
      vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
      const diskError = Object.assign(new Error(`disk failure at ${root}`), { code: 'ENOSPC', path: root });
      cryptoFailure.error = diskError;

      const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
      let failure: unknown;
      try {
        await source.install({
          id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '',
          source: 'marketplace', primaryKind: 'adapter',
        }, root);
      } catch (error) { failure = error; }

      expect(failure).toMatchObject({
        code: 'INSTALL_FAILED',
        primaryFailureCode: 'INSTALL_FAILED',
        recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
        packageManagerStage: 'post-add-content-hash',
        packageManagerErrno: 'ENOSPC',
        packageManagerDiagnostics: [expect.objectContaining({
          operation: 'pnpm.install-repair', output: 'ERR_PNPM_NO_OFFLINE_META',
        })],
      });
      expect((failure as Error).message).not.toContain(root);
      expect(JSON.stringify(failure)).not.toContain('repair-secret');
      expect(JSON.stringify(failure)).not.toContain('/private/path');
      expect(JSON.stringify(failure)).not.toContain(root);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('installBatch installs multiple verified bootstrap adapters with a single pnpm add and rolls back once', async () => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'kb-marketplace-install-batch-'));
    const actualCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    try {
      const cacheRoot = path.join(root, '.kb', 'v2', 'cache');
      const packagesDir = path.join(cacheRoot, 'packages');
      const pmRoot = path.join(root, 'pm');
      const corepackHome = path.join(pmRoot, 'corepack');
      const storeDir = path.join(pmRoot, 'store');
      const cacheDir = path.join(pmRoot, 'cache');
      await fs.mkdir(packagesDir, { recursive: true });
      await fs.mkdir(corepackHome, { recursive: true });

      const sealedBytes = Buffer.from('sealed-core-archive');
      const sealedSha256 = actualCrypto.createHash('sha256').update(sealedBytes).digest('hex');
      await fs.writeFile(path.join(packagesDir, `${sealedSha256}.tgz`), sealedBytes);
      const realCacheRoot = await fs.realpath(cacheRoot);
      const sealedArchive = path.join(realCacheRoot, 'packages', `${sealedSha256}.tgz`).split(path.sep).join('/');

      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'batch-fixture', private: true }));
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), [
        'minimumReleaseAge: 10080',
        'minimumReleaseAgeExclude: []',
        'overrides:',
        `  "@kb-labs/platform-core": "file:${sealedArchive}"`,
        '',
      ].join('\n'));
      await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\npackages: {}\n');

      const adapterA = Buffer.from('adapter-a-archive');
      const adapterASha = actualCrypto.createHash('sha256').update(adapterA).digest('hex');
      const adapterAIntegrity = `sha512-${actualCrypto.createHash('sha512').update(adapterA).digest('base64')}`;
      const adapterB = Buffer.from('adapter-b-archive');
      const adapterBSha = actualCrypto.createHash('sha256').update(adapterB).digest('hex');
      const adapterBIntegrity = `sha512-${actualCrypto.createHash('sha512').update(adapterB).digest('base64')}`;
      await fs.mkdir(path.join(packagesDir, 'sha256'), { recursive: true });
      await fs.writeFile(path.join(packagesDir, 'sha256', `${adapterASha}.tgz`), adapterA);
      await fs.writeFile(path.join(packagesDir, 'sha256', `${adapterBSha}.tgz`), adapterB);

      const logFile = path.join(root, 'pnpm-invocations.log');
      const fakePnpm = path.join(root, 'fake-pnpm.cjs');
      await fs.writeFile(fakePnpm, [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
        'const cmd = process.argv[2];',
        'if (cmd === "add") {',
        '  fs.mkdirSync(path.join(process.cwd(), "node_modules/@kb-labs/adapter-a"), { recursive: true });',
        '  fs.mkdirSync(path.join(process.cwd(), "node_modules/@kb-labs/adapter-b"), { recursive: true });',
        '  fs.writeFileSync(path.join(process.cwd(), "node_modules/@kb-labs/adapter-a/package.json"), JSON.stringify({ name: "@kb-labs/adapter-a", version: "1.0.0" }));',
        '  fs.writeFileSync(path.join(process.cwd(), "node_modules/@kb-labs/adapter-b/package.json"), JSON.stringify({ name: "@kb-labs/adapter-b", version: "1.0.0" }));',
        '  fs.writeFileSync(path.join(process.cwd(), "pnpm-lock.yaml"), [',
        '    "lockfileVersion: \\"9.0\\"",',
        '    "packages:",',
        `    "  \\"@kb-labs/adapter-a@1.0.0\\": { resolution: { integrity: \\"${adapterAIntegrity}\\" } }",`,
        `    "  \\"@kb-labs/adapter-b@1.0.0\\": { resolution: { integrity: \\"${adapterBIntegrity}\\" } }",`,
        '  ].join("\\n") + "\\n");',
        '}',
        '',
      ].join('\n'));

      const source = new NpmPackageSource({
        registryUrl: 'https://registry.test/',
        artifactCacheRoot: path.join(cacheRoot, 'packages'),
      });
      const installed = await source.installBatch([
        {
          pkg: { id: '@kb-labs/adapter-a', version: '1.0.0', integrity: adapterAIntegrity, source: 'marketplace', primaryKind: 'adapter' },
          sha256: adapterASha,
        },
        {
          pkg: { id: '@kb-labs/adapter-b', version: '1.0.0', integrity: adapterBIntegrity, source: 'marketplace', primaryKind: 'adapter' },
          sha256: adapterBSha,
        },
      ], root, {
        platformRuntimeCacheRoot: cacheRoot,
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '1.0.0', sha256: sealedSha256 }],
        platformRuntimeArtifacts: [],
        pnpm: { node: process.execPath, script: fakePnpm, corepackHome, offline: true, cacheDir, storeDir },
      });

      expect(installed).toHaveLength(2);
      expect(installed.map(item => ({ id: item.id, version: item.version, integrity: item.integrity, artifactSha256: item.artifactSha256 }))).toEqual([
        { id: '@kb-labs/adapter-a', version: '1.0.0', integrity: adapterAIntegrity, artifactSha256: adapterASha },
        { id: '@kb-labs/adapter-b', version: '1.0.0', integrity: adapterBIntegrity, artifactSha256: adapterBSha },
      ]);
      const calls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe('add');
      expect(calls[0]).toContain('--offline');

      const workspaceAfter = await fs.readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
      expect(workspaceAfter).toContain('@kb-labs/adapter-a@1.0.0');
      expect(workspaceAfter).toContain('@kb-labs/adapter-b@1.0.0');

      await source.rollbackInstall('@kb-labs/adapter-b', root);
      await source.rollbackInstall('@kb-labs/adapter-a', root);
      const allCalls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
      expect(allCalls).toHaveLength(2);
      expect(allCalls[1]?.[0]).toBe('install');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-054.11, S-054.4
  it('restores kb-create.manifest.json projections dropped by pnpm add for packages that remain installed', async () => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'kb-marketplace-manifest-proj-'));
    try {
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'projection-fixture', version: '1.0.0', packageManager: 'pnpm@11.4.0',
      }));
      const keptPkgDir = path.join(root, 'node_modules', '@kb-labs', 'sealed-kept');
      const removedPkgDir = path.join(root, 'node_modules', '@kb-labs', 'sealed-removed');
      await fs.mkdir(keptPkgDir, { recursive: true });
      await fs.mkdir(removedPkgDir, { recursive: true });
      const keptManifest = JSON.stringify({ schema: 'kb.create.manifest/v1', package: '@kb-labs/sealed-kept' });
      await fs.writeFile(path.join(keptPkgDir, 'kb-create.manifest.json'), keptManifest);
      await fs.writeFile(path.join(removedPkgDir, 'kb-create.manifest.json'), '{"package":"@kb-labs/sealed-removed"}');

      const binDirectory = path.join(root, 'bin');
      await fs.mkdir(binDirectory, { recursive: true });
      const pnpmShim = path.join(binDirectory, 'pnpm');
      await fs.writeFile(pnpmShim, [
        '#!/bin/sh',
        'if [ "$1" = "add" ]; then',
        '  rm -f node_modules/@kb-labs/sealed-kept/kb-create.manifest.json',
        '  rm -rf node_modules/@kb-labs/sealed-removed',
        '  mkdir -p node_modules/@kb-labs/test-adapter',
        '  printf "%s\\n" \'{"name":"@kb-labs/test-adapter","version":"1.0.0"}\' > node_modules/@kb-labs/test-adapter/package.json',
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'), { mode: 0o700 });
      vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);

      const source = new NpmPackageSource({ registryUrl: 'https://registry.test/' });
      const installed = await source.install({
        id: '@kb-labs/test-adapter', version: '1.0.0', integrity: '',
        source: 'marketplace', primaryKind: 'adapter',
      }, root);

      expect(installed.id).toBe('@kb-labs/test-adapter');
      await expect(fs.readFile(path.join(keptPkgDir, 'kb-create.manifest.json'), 'utf8')).resolves.toBe(keptManifest);
      await expect(fs.access(path.join(removedPkgDir, 'kb-create.manifest.json'))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
