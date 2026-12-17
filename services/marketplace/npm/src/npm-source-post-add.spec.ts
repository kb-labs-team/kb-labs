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
});
