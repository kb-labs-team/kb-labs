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

  // case: S-054.26
  it('installs multiple bootstrap pins in a single pnpm add invocation and rolls back once on shared failure', async () => {
    const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'kb-marketplace-batch-'));
    try {
      const crypto = await import('node:crypto');
      const cacheRoot = path.join(root, '.kb', 'v2', 'cache');
      const packagesCache = path.join(cacheRoot, 'packages');
      await fs.mkdir(packagesCache, { recursive: true });
      const sealedBytes = Buffer.from('sealed-core');
      const sealedSha = crypto.createHash('sha256').update(sealedBytes).digest('hex');
      const sealedTar = path.join(packagesCache, `${sealedSha}.tgz`);
      await fs.writeFile(sealedTar, sealedBytes);

      const makePkgArchive = async (name: string) => {
        const buf = Buffer.from(`archive:${name}`);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        const integrity = `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
        const shaDir = path.join(cacheRoot, 'sha256');
        await fs.mkdir(shaDir, { recursive: true });
        await fs.writeFile(path.join(shaDir, `${sha256}.tgz`), buf);
        return { name, sha256, integrity };
      };
      const alpha = await makePkgArchive('@kb-labs/adapters-alpha');
      const beta = await makePkgArchive('@kb-labs/adapters-beta');

      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: 'batch-fixture', version: '1.0.0', packageManager: 'pnpm@11.4.0',
      }));
      await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), [
        'overrides:',
        `  "@kb-labs/core": "file:${sealedTar}"`,
        'minimumReleaseAge: 10080',
        'minimumReleaseAgeExclude: []',
        '',
      ].join('\n'));
      const argsLog = path.join(root, 'pnpm-calls.log');
      const pnpmScript = path.join(root, 'fake-pnpm.mjs');
      await fs.writeFile(pnpmScript, [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `const log = ${JSON.stringify(argsLog)};`,
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(log, JSON.stringify(args) + "\\n");',
        'if (args[0] === "add") {',
        '  fs.mkdirSync("node_modules/@kb-labs/adapters-alpha", { recursive: true });',
        '  fs.mkdirSync("node_modules/@kb-labs/adapters-beta", { recursive: true });',
        '  fs.writeFileSync("node_modules/@kb-labs/adapters-alpha/package.json", JSON.stringify({ name: "@kb-labs/adapters-alpha", version: "1.0.0" }));',
        '  fs.writeFileSync("node_modules/@kb-labs/adapters-beta/package.json", JSON.stringify({ name: "@kb-labs/adapters-beta", version: "1.0.0" }));',
        '  fs.writeFileSync("pnpm-lock.yaml", [',
        '    "lockfileVersion: 9.0",',
        '    "packages:",',
        `    "  \\"@kb-labs/adapters-alpha@1.0.0\\": { resolution: { integrity: \\"${alpha.integrity}\\" } }",`,
        `    "  \\"@kb-labs/adapters-beta@1.0.0\\": { resolution: { integrity: \\"${beta.integrity}\\" } }",`,
        '  ].join("\\n") + "\\n");',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
        '',
      ].join('\n'));

      const source = new NpmPackageSource({
        registryUrl: 'https://registry.test/',
        artifactCacheRoot: cacheRoot,
      });
      const sharedBootstrap = {
        pnpm: {
          node: process.execPath,
          script: pnpmScript,
          corepackHome: path.join(root, 'corepack'),
          offline: true,
          cacheDir: path.join(root, 'pnpm-cache'),
          storeDir: path.join(root, 'pnpm-store'),
        },
        platformRuntimeCacheRoot: cacheRoot,
        sealedArtifacts: [{ package: '@kb-labs/core', version: '1.0.0', sha256: sealedSha }],
        platformRuntimeArtifacts: [],
        preferCachedArchive: true,
      };
      const installed = await source.installBatch([
        {
          pkg: { id: alpha.name, version: '1.0.0', integrity: alpha.integrity, source: 'marketplace', primaryKind: 'adapter' },
          opts: { bootstrap: { ...sharedBootstrap, sha256: alpha.sha256 } },
        },
        {
          pkg: { id: beta.name, version: '1.0.0', integrity: beta.integrity, source: 'marketplace', primaryKind: 'adapter' },
          opts: { bootstrap: { ...sharedBootstrap, sha256: beta.sha256 } },
        },
      ], root);

      expect(installed).toHaveLength(2);
      expect(installed.map(item => item.id)).toEqual([alpha.name, beta.name]);
      const calls = (await fs.readFile(argsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
      expect(calls).toHaveLength(1);
      expect(calls[0]![0]).toBe('add');
      expect(calls[0]!.filter(arg => arg.startsWith('file://'))).toHaveLength(2);

      // Rolling back both entries from the same batch reconciles only once.
      await source.rollbackInstall(alpha.name, root);
      await source.rollbackInstall(beta.name, root);
      const afterRollback = (await fs.readFile(argsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
      expect(afterRollback).toHaveLength(2);
      expect(afterRollback[1]![0]).toBe('install');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
