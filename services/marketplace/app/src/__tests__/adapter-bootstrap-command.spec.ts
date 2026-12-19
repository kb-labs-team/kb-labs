import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough, Readable } from 'node:stream';
import { encodeEntryKey, STORE_ENTRY_SCHEMA } from '@kb-labs/core-extension-store';
import { DiagnosticCollector, readMarketplaceLock } from '@kb-labs/core-discovery';
import type { MarketplaceBootstrapRequest, MarketplaceBootstrapResult } from '@kb-labs/marketplace-contracts';
import { MarketplaceBootstrapInstallError, MarketplaceInstallRollbackError } from '@kb-labs/marketplace-core';
import { PackageInstallError } from '@kb-labs/marketplace-npm';
import { runAdapterBootstrapCommand } from '../adapter-bootstrap.js';

const request: MarketplaceBootstrapRequest = {
  schema: 'kb.marketplace.bootstrap/v1',
  adapters: [{
    id: 'filesystem-storage',
    package: '@kb-labs/adapters-fs',
    version: '2.120.1',
    sha256: 'a'.repeat(64),
    integrity: 'sha256-' + Buffer.from('b'.repeat(32)).toString('base64'),
    source: { kind: 'npm', url: 'https://packages.example.test/npm' },
  }],
  sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: 'c'.repeat(64) }],
  platformRuntimeArtifacts: [],
  platformRuntimeCacheRoot: '/install/.kb/v2/cache',
  pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
  mutationLock: { path: '/install/.kb/v2/marketplace.lock.guard', token: 'fixture-mutation-token' },
};

describe('marketplace-app bootstrap-adapters command', () => {
  const outputs: PassThrough[] = [];

  afterEach(() => {
    for (const stream of outputs) { stream.destroy(); }
    outputs.length = 0;
  });

  function outputStream() {
    const stream = new PassThrough();
    outputs.push(stream);
    return stream;
  }

  it('executes the machine request without starting the Marketplace daemon and writes one success envelope', async () => {
    const result: MarketplaceBootstrapResult = {
      schema: 'kb.marketplace.bootstrap-result/v1',
      installed: [{
        id: 'filesystem-storage',
        kind: 'adapter',
        package: '@kb-labs/adapters-fs',
        version: '2.120.1',
        sha256: 'a'.repeat(64),
        integrity: request.adapters[0]?.integrity ?? '',
        source: { kind: 'npm', url: 'https://packages.example.test/npm' },
        signatureStatus: 'unsigned',
        enabled: true,
      }],
    };
    const service = { bootstrapAdapters: vi.fn().mockResolvedValue(result) };
    const createService = vi.fn().mockResolvedValue(service);
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'],
      cwd: '/platform-root',
      stdin: Readable.from([JSON.stringify(request)]),
      stdout,
      createService,
    });

    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode).toBe(0);
    expect(createService).toHaveBeenCalledWith('/platform-root');
    expect(service.bootstrapAdapters).toHaveBeenCalledWith(request);
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output)).toEqual({ ok: true, data: result });
  });

  it('returns a typed input error before creating a service when the request is malformed', async () => {
    const createService = vi.fn();
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'],
      cwd: '/platform-root',
      stdin: Readable.from(['{"schema":"kb.marketplace.bootstrap/v1","adapters":[]}']),
      stdout,
      createService,
    });

    expect(exitCode).toBe(1);
    expect(createService).not.toHaveBeenCalled();
    const output = Buffer.concat(chunks).toString('utf8');
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('preserves safe package-manager fields from the real rollback error in the direct CLI envelope', async () => {
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/adapters-fs@2.120.1',
      'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
      undefined,
      [{
        operation: 'pnpm.add', stream: 'stderr', exitCode: 1,
        output: 'PNPM_OBSERVED_ERRNO_ENOENT', syscall: 'scandir', pathCategory: 'store',
      }],
      { primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED' },
      { packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT', packageManagerSyscall: 'scandir', packageManagerPathCategory: 'store' },
    );
    const bootstrapError = new MarketplaceBootstrapInstallError(packageManagerError);
    const createService = vi.fn().mockResolvedValue({ bootstrapAdapters: vi.fn().mockRejectedValue(bootstrapError) });
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'], cwd: '/private/platform-root',
      stdin: Readable.from([JSON.stringify(request)]), stdout, createService,
    });

    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode).toBe(1);
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_INSTALL_FAILED',
        cause: 'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
        details: {
          packageManagerDiagnostic: 'PNPM_OBSERVED_ERRNO_ENOENT', packageManagerStage: 'pnpm-add',
          packageManagerErrno: 'ENOENT', packageManagerSyscall: 'scandir', packageManagerPathCategory: 'store',
        },
      },
    });
    expect(output).not.toContain('/private/platform-root');
  });

  it('keeps a safe pnpm diagnostic when stderr does not identify a syscall or path', async () => {
    const packageManagerError = new PackageInstallError(
      'INSTALL_FAILED',
      '@kb-labs/adapters-fs@2.120.1',
      'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
      undefined,
      [{ operation: 'pnpm.add', stream: 'stdout', exitCode: 1, output: 'PNPM_OBSERVED_ERRNO_ENOENT', enoentShape: 'PNPM_ENOENT_STDOUT_NDJSON_STACK' }],
      { primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED' },
      { packageManagerStage: 'pnpm-add' },
    );
    const rollbackError = new MarketplaceInstallRollbackError(
      '@kb-labs/adapters-fs', 'platform', 'npm', '/private/platform-root', packageManagerError,
      new AggregateError([new Error('offline reconcile failed')], 'Marketplace install rollback failed'),
    );
    const createService = vi.fn().mockResolvedValue({ bootstrapAdapters: vi.fn().mockRejectedValue(rollbackError) });
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'], cwd: '/private/platform-root',
      stdin: Readable.from([JSON.stringify(request)]), stdout, createService,
    });

    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      error: {
        code: 'KB_MARKETPLACE_INSTALL_FAILED',
        details: { packageManagerDiagnostic: 'PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDOUT_NDJSON_STACK', packageManagerStage: 'pnpm-add' },
      },
    });
    expect(JSON.parse(output).error.details).not.toHaveProperty('packageManagerErrno');
    expect(JSON.parse(output).error.details).not.toHaveProperty('packageManagerSyscall');
    expect(JSON.parse(output).error.details).not.toHaveProperty('packageManagerPathCategory');
    expect(output).not.toContain('/private/platform-root');
  });

  it('rejects a non-machine invocation without starting the service', async () => {
    const createService = vi.fn();
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters'],
      cwd: '/platform-root',
      stdin: Readable.from([JSON.stringify(request)]),
      stdout,
      createService,
    });

    expect(exitCode).toBe(1);
    expect(createService).not.toHaveBeenCalled();
    expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toMatchObject({ ok: false });
  });

  // case: S-023.17
  it('preserves an Extension Store Marketplace plugin through the CLI entrypoint without adding resolvedPath', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-cli-bootstrap-'));
    try {
      const stageRootRaw = path.join(tempRoot, 'stage');
      await fs.mkdir(stageRootRaw, { recursive: true });
      const stageRoot = await fs.realpath(stageRootRaw);
      const kbHome = path.join(tempRoot, 'kb-home');
      const sourceUrl = 'https://packages.example.test/npm';
      const pluginId = '@kb-labs/commit';
      const version = '2.121.0';
      const manifest = { schema: 'kb.plugin/3', id: pluginId, version };
      const packageJson = { name: pluginId, version, kb: { manifest: './kb.plugin.json' } };

      const packStage = path.join(tempRoot, 'pack');
      const pkgDir = path.join(packStage, 'package');
      await fs.mkdir(pkgDir, { recursive: true });
      await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(packageJson));
      await fs.writeFile(path.join(pkgDir, 'kb.plugin.json'), JSON.stringify(manifest));
      const archivePath = path.join(tempRoot, 'commit.tgz');
      execFileSync('tar', ['-czf', archivePath, '-C', packStage, 'package']);
      const archiveBytes = await fs.readFile(archivePath);
      const sha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');
      const integrity = `sha512-${crypto.createHash('sha512').update(archiveBytes).digest('base64')}`;

      const cachedArtifact = path.join(kbHome, 'store', 'artifacts', 'sha256', `${sha256}.tgz`);
      await fs.mkdir(path.dirname(cachedArtifact), { recursive: true });
      await fs.writeFile(cachedArtifact, archiveBytes);

      const entryDir = path.join(kbHome, 'store', 'entries', encodeEntryKey(pluginId, version));
      const entryPkgDir = path.join(entryDir, 'node_modules', ...pluginId.split('/'));
      await fs.mkdir(entryPkgDir, { recursive: true });
      await fs.writeFile(path.join(entryPkgDir, 'package.json'), JSON.stringify(packageJson));
      await fs.writeFile(path.join(entryPkgDir, 'kb.plugin.json'), JSON.stringify(manifest));
      await fs.writeFile(path.join(entryDir, 'entry.json'), JSON.stringify({
        schema: STORE_ENTRY_SCHEMA, name: pluginId, version, kind: 'plugin',
        integrity, artifactSha256: sha256, manifest, installedAt: '2026-12-18T00:00:00.000Z',
      }));

      const mutationLockPath = path.join(stageRoot, '.kb', 'v2', 'marketplace.lock.guard');
      const cacheRoot = path.join(stageRoot, '.kb', 'v2', 'cache');
      await fs.mkdir(cacheRoot, { recursive: true });
      const sealedBytes = Buffer.from('sealed-platform-core-fixture');
      const sealedSha = crypto.createHash('sha256').update(sealedBytes).digest('hex');
      const sealedArchivePath = path.join(cacheRoot, 'packages', `${sealedSha}.tgz`);
      await fs.mkdir(path.dirname(sealedArchivePath), { recursive: true });
      await fs.writeFile(sealedArchivePath, sealedBytes);
      await fs.writeFile(path.join(stageRoot, 'package.json'), JSON.stringify({ name: 'kb-stage', private: true }));
      await fs.writeFile(
        path.join(stageRoot, 'pnpm-workspace.yaml'),
        `overrides:\n  "@kb-labs/platform-core": file:${sealedArchivePath.split(path.sep).join('/')}\n`,
      );
      await fs.writeFile(path.join(stageRoot, '.kb', 'kb.config.json'), JSON.stringify({
        marketplace: { sources: [{ kind: 'npm', url: sourceUrl }] },
      }));
      await fs.writeFile(mutationLockPath, JSON.stringify({
        schema: 'kb.marketplace.mutation-lock/v1', token: 'cli-bootstrap-token', pid: process.pid,
      }));

      const cliRequest: MarketplaceBootstrapRequest = {
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [],
        preservedEntries: [{
          id: pluginId,
          kind: 'plugin',
          entry: {
            source: 'marketplace',
            package: pluginId,
            version,
            integrity,
            primaryKind: 'plugin',
            provides: ['plugin'],
            enabled: true,
            marketplaceSource: 'npm',
            marketplaceSourceUrl: sourceUrl,
            signatureStatus: 'unsigned',
            artifactSha256: sha256,
          },
        }],
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version, sha256: sealedSha }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: cacheRoot,
        pnpm: {
          node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack',
          offline: true, cacheDir: path.join(tempRoot, 'pm-cache'), storeDir: path.join(tempRoot, 'pm-store'),
        },
        mutationLock: { path: mutationLockPath, token: 'cli-bootstrap-token' },
      };

      const binPath = fileURLToPath(new URL('../../dist/bin.js', import.meta.url));
      const run = spawnSync(process.execPath, [binPath, 'bootstrap-adapters', '--json'], {
        cwd: stageRoot,
        input: JSON.stringify(cliRequest),
        encoding: 'utf8',
        env: { ...process.env, KB_HOME: kbHome },
      });

      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      const envelope = JSON.parse(run.stdout.trim()) as { ok: boolean; data?: MarketplaceBootstrapResult };
      expect(envelope.ok).toBe(true);
      expect(envelope.data?.installed[0]?.resolvedPath).toBeUndefined();
      const lock = await readMarketplaceLock(stageRoot, new DiagnosticCollector(), 'platform');
      expect(lock?.plugins[pluginId]).toMatchObject({
        package: pluginId, version, enabled: true, primaryKind: 'plugin', provides: ['plugin'],
      });
      expect((lock?.plugins[pluginId] as { resolvedPath?: string } | undefined)?.resolvedPath).toBeUndefined();
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });
});
