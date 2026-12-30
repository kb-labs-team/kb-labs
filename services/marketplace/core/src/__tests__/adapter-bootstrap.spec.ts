import { afterEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MarketplaceBootstrapRequest, MarketplaceBootstrapRuntimeDependency, MarketplaceInstallOptions, MarketplaceSource } from '@kb-labs/marketplace-contracts';
import type { InstalledPackage, ResolvedPackage } from '@kb-labs/marketplace-contracts';
import type { MarketplaceAdapterEntry, MarketplaceEntry } from '@kb-labs/plugin-contracts';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { toErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { createInstallOwnedRelativePath, DiagnosticCollector, isUserOwnedLinkPath, readMarketplaceLock } from '@kb-labs/core-discovery';
import { createBootstrapProgressEmitter, MarketplaceBootstrapInstallError, MarketplaceInstallRollbackError, MarketplaceService } from '../marketplace-service.js';

const sourceUrl = 'https://packages.example.test/npm';
const archive = Buffer.from('adapter archive fixture');
const integrity = `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}`;
const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
const mutationToken = 'fixture-marketplace-mutation-token';

describe('Marketplace bootstrap package-manager diagnostics', () => {
  // case: S-054.26
  it('preserves only complete allowlisted diagnostic lines and reports outer restore failure', () => {
    const failure = Object.assign(new Error('private output'), {
      code: 'INSTALL_FAILED', primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
      packageManagerStage: 'pnpm-add', details: { packageManagerDiagnostic: 'ERR_PNPM_FETCH_404\nPNPM_OBSERVED_ERRNO_ENOENT' },
    });
    const envelope = toErrorEnvelope(new MarketplaceBootstrapInstallError(failure, true));
    expect(envelope).toMatchObject({
      cause: 'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PACKAGE_MANAGER_STATE_RESTORE_FAILED).',
      details: { packageManagerDiagnostic: 'ERR_PNPM_FETCH_404\nPNPM_OBSERVED_ERRNO_ENOENT' },
    });
    for (const diagnostic of ['ERR_PNPM_FETCH_404\nprivate token', Array(10).fill('ERR_PNPM_FETCH_404').join('\n')]) {
      const unsafe = Object.assign(new Error('private output'), { packageManagerStage: 'pnpm-add', details: { packageManagerDiagnostic: diagnostic } });
      expect(toErrorEnvelope(new MarketplaceBootstrapInstallError(unsafe)).details).not.toHaveProperty('packageManagerDiagnostic');
    }
  });

  it('preserves the unstructured ENOENT fingerprint through the bootstrap envelope', () => {
    const diagnostic = 'PNPM_OBSERVED_ERRNO_ENOENT\nPNPM_ENOENT_STDERR_PLAIN_EMBEDDED_LONG';
    const failure = Object.assign(new Error('private output'), {
      code: 'INSTALL_FAILED', packageManagerStage: 'pnpm-add', details: { packageManagerDiagnostic: diagnostic },
    });
    expect(toErrorEnvelope(new MarketplaceBootstrapInstallError(failure)).details)
      .toMatchObject({ packageManagerDiagnostic: diagnostic });
  });

  it('projects only safe nested ENOENT fields into the CLI bootstrap envelope', () => {
    const packageInstallError = Object.assign(new Error('pnpm add failed'), {
      packageManagerStage: 'pnpm-add',
      packageManagerErrno: 'ENOENT',
      packageManagerSyscall: 'open',
      packageManagerPathCategory: 'store',
    });
    const error = new MarketplaceInstallRollbackError(
      '@kb-labs/adapters-fs', 'platform', 'npm', '/platform-root',
      packageInstallError, new Error('offline reconcile failed'),
    );

    expect(toErrorEnvelope(error)).toMatchObject({
      code: 'KB_MARKETPLACE_INSTALL_FAILED',
      details: {
        package: '@kb-labs/adapters-fs', scope: 'platform', source: 'npm',
        packageManagerDiagnostic: 'PNPM_OBSERVED_ERRNO_ENOENT', packageManagerStage: 'pnpm-add',
        packageManagerErrno: 'ENOENT', packageManagerSyscall: 'open', packageManagerPathCategory: 'store',
      },
    });
    expect(JSON.stringify(toErrorEnvelope(error))).not.toContain('/private/path');
  });
});

interface FixturePin {
  id: string;
  package: string;
  version: string;
  sha256: string;
  integrity: string;
  kind?: 'adapter' | 'plugin';
  runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[];
}

class FixtureMarketplaceSource implements MarketplaceSource {
  readonly kind = 'npm' as const;
  readonly sourceUrl = sourceUrl;
  readonly installed: string[] = [];
  readonly verified: Array<{ package: string; sha256: string }> = [];
  readonly rolledBack: string[] = [];
  readonly committed: string[] = [];
  readonly stagedRuntimeDependencies: MarketplaceBootstrapRuntimeDependency[] = [];
  failStageVerification = false;
  failInstallPackage?: string;
  failVerifyPackage?: string;
  installHook?: () => Promise<void>;
  readonly supportsMixedOfflineBatch = true;
  installBatch?: MarketplaceSource['installBatch'] = async (items, root) => {
    const out: InstalledPackage[] = [];
    for (const item of items) {
      try {
        out.push(await this.install(item.pkg, root, item.opts));
      } catch (err) {
        for (const done of out) {
          await this.rollbackInstall(done.id);
        }
        throw err;
      }
    }
    return out;
  };

  constructor(
    readonly pins: readonly FixturePin[],
    private readonly packageRoots: ReadonlyMap<string, string>,
  ) {}

  async resolveIdentity(identity: string) {
    const pin = this.pins.find(candidate => identity === `${candidate.package}@${candidate.version}`);
    if (!pin) { return { status: 'not-found-unowned' as const }; }
    return {
      status: 'found' as const,
      package: {
        id: pin.package,
        version: pin.version,
        integrity: pin.integrity,
        primaryKind: (pin.kind ?? 'adapter') as 'adapter' | 'plugin',
      },
    };
  }

  async verifyArtifact(pkg: ResolvedPackage, expectedSha256: string, _options?: { offline?: boolean }): Promise<void> {
    this.verified.push({ package: pkg.id, sha256: expectedSha256 });
    if (pkg.id === this.failVerifyPackage || expectedSha256 !== this.pins.find(pin => pin.package === pkg.id)?.sha256) {
      throw new Error('verified artifact does not match the candidate pin');
    }
  }

  async verifyBootstrapStage(_root: string, _sealed: Array<{ package: string; version: string; sha256: string }>, runtimeDependencies: MarketplaceBootstrapRuntimeDependency[] = []): Promise<void> {
    this.stagedRuntimeDependencies.push(...runtimeDependencies);
    if (this.failStageVerification) { throw new Error('fixture staged graph verification failed'); }
  }

  async prepareRuntimeDependency(dependency: MarketplaceBootstrapRuntimeDependency, root: string): Promise<void> {
    const archivePath = path.join(root, '.kb', 'v2', 'cache', 'marketplace', 'packages', `${dependency.sha256}.tgz`);
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.writeFile(archivePath, 'fixture-runtime-archive');
    await fs.appendFile(path.join(root, 'pnpm-workspace.yaml'), `\n# fixture override ${dependency.package}\n`);
  }

  async resolve(spec: string): Promise<ResolvedPackage> {
    const result = await this.resolveIdentity(spec);
    if (result.status !== 'found') { throw new Error(`unexpected package spec ${spec}`); }
    return { ...result.package, source: 'marketplace' };
  }

  async install(pkg: ResolvedPackage, _root: string, _opts?: MarketplaceInstallOptions): Promise<InstalledPackage> {
    this.installed.push(pkg.id);
    await this.installHook?.();
    if (pkg.id === this.failInstallPackage) { throw new Error('fixture package install failed'); }
    const pin = this.pins.find(candidate => candidate.package === pkg.id);
    if (!pin) { throw new Error(`unexpected package ${pkg.id}`); }
    return {
      id: pkg.id,
      version: pkg.version,
      packageRoot: this.packageRoots.get(pkg.id)!,
      integrity: pkg.integrity,
      artifactSha256: this.pins.find(candidate => candidate.package === pkg.id)!.sha256,
    };
  }

  async commitInstall(packageId: string): Promise<void> { this.committed.push(packageId); }
  async rollbackInstall(packageId: string): Promise<void> { this.rolledBack.push(packageId); }
  async remove(): Promise<void> {}
}

describe('MarketplaceService.bootstrapAdapters', () => {
  let temporaryRoot: string | undefined;
  let mutationLockPath: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (temporaryRoot) { await fs.rm(temporaryRoot, { recursive: true, force: true }); }
    temporaryRoot = undefined;
    mutationLockPath = undefined;
  });

  async function createService(pins: readonly FixturePin[], versionedLayout = false, opts?: { allowLocalPaths?: boolean }) {
    temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-bootstrap-'));
    const platformRoot = versionedLayout ? path.join(temporaryRoot, 'versions', '2.120.1') : temporaryRoot;
    mutationLockPath = versionedLayout
      ? path.join(temporaryRoot, 'state', 'marketplace.lock.guard')
      : path.join(temporaryRoot, '.kb', 'v2', 'marketplace.lock.guard');
    if (versionedLayout) {
      await fs.mkdir(platformRoot, { recursive: true });
      await fs.mkdir(path.join(temporaryRoot, 'state'), { recursive: true });
      await fs.symlink(platformRoot, path.join(temporaryRoot, 'current'), 'dir');
    }
    await fs.mkdir(path.dirname(mutationLockPath), { recursive: true });
    await fs.writeFile(mutationLockPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });
    const roots = new Map<string, string>();
    for (const pin of pins) {
      const packageRoot = path.join(platformRoot, 'source-packages', pin.package);
      const manifestPath = path.join(packageRoot, 'dist', 'adapter-manifest.js');
      await fs.mkdir(path.dirname(manifestPath), { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
        name: pin.package,
        version: pin.version,
        ...(pin.kind === 'plugin' ? { kb: { manifest: './kb.plugin.json' } } : { kb: { adapter: { manifest: './dist/adapter-manifest.js' } } }),
      }));
      if (pin.kind === 'plugin') {
        await fs.writeFile(path.join(packageRoot, 'kb.plugin.json'), JSON.stringify({ schema: 'kb.plugin/3', id: pin.id, version: pin.version }));
      } else {
        await fs.writeFile(manifestPath, `export const manifest = ${JSON.stringify({
          schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: pin.id, name: pin.id, version: pin.version,
          type: 'core', implements: 'ITestAdapter', networkRequired: false,
        })};`);
      }
      await fs.writeFile(path.join(packageRoot, 'dist', 'index.js'), 'export const manifest = {};');
      roots.set(pin.package, packageRoot);
    }
    const source = new FixtureMarketplaceSource(pins, roots);
    const service = new MarketplaceService({
      platformRoot,
      sources: [source],
      logger: new NoOpLogger(),
      allowLocalPaths: opts?.allowLocalPaths,
      resolveSelectedAdapterSlot: async () => null,
    });
    return { service, source, root: temporaryRoot };
  }

  function request(adapters: readonly FixturePin[], overrides: Partial<MarketplaceBootstrapRequest> = {}): MarketplaceBootstrapRequest {
    if (!temporaryRoot || !mutationLockPath) { throw new Error('test root has not been created'); }
    return {
      schema: 'kb.marketplace.bootstrap/v1',
      adapters: adapters.map(({ id, package: packageName, version, sha256: digest, integrity: pinIntegrity, runtimeDependencies }) => ({
        id,
        package: packageName,
        version,
        sha256: digest,
        integrity: pinIntegrity,
        source: { kind: 'npm', url: sourceUrl },
        ...(runtimeDependencies ? { runtimeDependencies } : {}),
      })),
      sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: '1'.repeat(64) }],
      platformRuntimeArtifacts: [],
      platformRuntimeCacheRoot: path.join(path.dirname(mutationLockPath), 'cache'),
      pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
      mutationLock: { path: mutationLockPath, token: mutationToken },
      ...overrides,
    };
  }

  // case: S-054.26
  it('projects a source install failure through the bootstrap envelope after rollback', async () => {
    const pin = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity };
    const { service, source } = await createService([pin]);
    source.installHook = async () => {
      throw Object.assign(new Error('pnpm add failed'), {
        code: 'INSTALL_FAILED', primaryFailureCode: 'INSTALL_FAILED', recoveryFailureCode: 'PNPM_OFFLINE_RECONCILE_FAILED',
        packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT',
      });
    };
    let failure: unknown;
    try { await service.bootstrapAdapters(request([pin])); } catch (error) { failure = error; }
    expect(toErrorEnvelope(failure)).toMatchObject({ code: 'KB_MARKETPLACE_INSTALL_FAILED',
      cause: 'Marketplace install failed (INSTALL_FAILED); package-manager recovery failed (PNPM_OFFLINE_RECONCILE_FAILED).',
      details: { packageManagerStage: 'pnpm-add', packageManagerErrno: 'ENOENT' } });
  });

  it('installs an exact Marketplace package whose manifest identity differs from its npm name and records provenance', async () => {
    const pin = {
      id: 'filesystem-storage',
      package: '@kb-labs/adapters-fs',
      version: '2.120.1',
      sha256,
      integrity,
    };
    const { service, source, root } = await createService([pin]);

    const result = await service.bootstrapAdapters(request([pin]));

    expect(source.verified).toEqual([{ package: pin.package, sha256: pin.sha256 }]);
    expect(source.installed).toEqual([pin.package]);
    expect(result.installed).toEqual([{
      id: pin.id,
      kind: 'adapter',
      package: pin.package,
      version: pin.version,
      sha256: pin.sha256,
      integrity: pin.integrity,
      source: { kind: 'npm', url: sourceUrl },
      signatureStatus: 'unsigned',
      enabled: true,
      managedBy: 'release-default',
      resolvedPath: './source-packages/@kb-labs/adapters-fs',
    }]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      adapters: {
        [pin.id]: {
          source: 'marketplace',
          package: pin.package,
          version: pin.version,
          integrity: pin.integrity,
          marketplaceSource: 'npm',
          marketplaceSourceUrl: sourceUrl,
        },
      },
    });
  });

  it('accepts only the active Go mutation lease and leaves its guard owned by Go', async () => {
    const pin = { id: 'filesystem-storage', package: 'filesystem-storage', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([pin]);
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    const guardBefore = await fs.readFile(guardPath, 'utf8');

    await expect(service.bootstrapAdapters(request([pin], {
      mutationLock: { path: guardPath, token: 'not-the-active-owner-token' },
    }))).rejects.toMatchObject({ envelope: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    expect(source.installed).toEqual([]);
    expect(await fs.readFile(guardPath, 'utf8')).toBe(guardBefore);

    const result = await service.bootstrapAdapters(request([pin]));
    expect(result.installed).toMatchObject([{ id: pin.id, package: pin.package }]);
    expect(await fs.readFile(guardPath, 'utf8')).toBe(guardBefore);
  });

  it('fails with a typed stale-lease recovery diagnostic without deleting the lease', async () => {
    const pin = { id: 'filesystem-storage', package: 'filesystem-storage', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([pin]);
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    const staleLease = { schema: 'kb.marketplace.mutation-lock/v1', token: 'stale-owner-token-123', pid: 2_147_483_647 };
    const serializedLease = JSON.stringify(staleLease);
    await fs.writeFile(guardPath, serializedLease, { mode: 0o600 });
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValue(31_001);

    await expect(service.install({ scope: 'platform' }, [`${pin.package}@${pin.version}`])).rejects.toMatchObject({
      envelope: {
        code: 'KB_MARKETPLACE_MUTATION_BUSY',
        message: expect.stringContaining('stale'),
        hint: expect.stringContaining('<install-root>/.kb/v2/marketplace.lock.guard'),
      },
    });
    expect(source.installed).toEqual([]);
    expect(await fs.readFile(guardPath, 'utf8')).toBe(serializedLease);
  });

  it('preflights every exact package digest before installing any adapter', async () => {
    const pins = [
      { id: 'adapter-one', package: '@kb-labs/adapter-one', version: '1.0.0', sha256, integrity },
      { id: 'adapter-two', package: '@kb-labs/adapter-two', version: '1.0.0', sha256: '2'.repeat(64), integrity },
    ];
    const { service, source, root } = await createService(pins);
    source.failVerifyPackage = pins[1]!.package;

    await expect(service.bootstrapAdapters(request(pins))).rejects.toThrow('verified artifact does not match');

    expect(source.verified.map(item => item.package)).toEqual(pins.map(pin => pin.package));
    expect(source.installed).toEqual([]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  it('passes exact platform runtime dependency closure through staged verification', async () => {
    const dependencyIntegrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
    const pin: FixturePin = {
      id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity,
      runtimeDependencies: [{
        from: '@kb-labs/adapters-fs', package: '@kb-labs/sdk-helper', range: '^2.0.0', version: '2.0.1', sha256: '7'.repeat(64),
        integrity: dependencyIntegrity, dependencyType: 'dependency', owner: 'platform',
      }],
    };
    const { service, source, root } = await createService([pin]);
    await expect(service.bootstrapAdapters(request([pin], {
      platformRuntimeArtifacts: [{ package: '@kb-labs/sdk-helper', version: '2.0.1', sha256: '7'.repeat(64), integrity: dependencyIntegrity }],
    }))).resolves.toMatchObject({ installed: [{ id: pin.id }] });
    expect(source.verified).toEqual([{ package: pin.package, sha256: pin.sha256 }]);
    expect(source.installed).toEqual([pin.package]);
    expect(source.stagedRuntimeDependencies).toEqual(pin.runtimeDependencies);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).not.toBeNull();
  });

  it('rejects a platform runtime edge absent from the separate sealed inventory before mutation', async () => {
    const dependencyIntegrity = `sha512-${Buffer.alloc(64, 8).toString('base64')}`;
    const pin: FixturePin = {
      id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity,
      runtimeDependencies: [{
        from: '@kb-labs/adapters-fs', package: '@kb-labs/sdk-helper', range: '^2.0.0', version: '2.0.1', sha256: '8'.repeat(64),
        integrity: dependencyIntegrity, dependencyType: 'dependency', owner: 'platform',
      }],
    };
    const { service, source, root } = await createService([pin]);
    await expect(service.bootstrapAdapters(request([pin]))).rejects.toThrow('not sealed in this plan');
    expect(source.installed).toEqual([]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  it('restores runtime override files and archive cache when staged verification fails', async () => {
    const bytes = Buffer.from('fixture-runtime-archive');
    const dependency: MarketplaceBootstrapRuntimeDependency = {
      from: '@kb-labs/adapters-fs', package: '@kb-labs/shared-contracts', range: '^2.0.0', version: '2.0.1',
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
      dependencyType: 'dependency', owner: 'marketplace', source: { kind: 'npm', url: sourceUrl },
    };
    const pin: FixturePin = {
      id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity,
      runtimeDependencies: [dependency],
    };
    const { service, source, root } = await createService([pin]);
    source.failStageVerification = true;
    const workspacePath = path.join(root, 'pnpm-workspace.yaml');
    await fs.writeFile(workspacePath, 'overrides:\n  existing: 1.0.0\n');
    await expect(service.bootstrapAdapters(request([pin]))).rejects.toThrow('fixture staged graph verification failed');
    expect(await fs.readFile(workspacePath, 'utf8')).toBe('overrides:\n  existing: 1.0.0\n');
    await expect(fs.stat(path.join(root, '.kb', 'v2', 'cache', 'marketplace', 'packages', `${dependency.sha256}.tgz`)))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  it('preserves a disabled active adapter over a candidate default with the same identity', async () => {
    const active = { id: 'filesystem-storage', package: '@vendor/fs-previous', version: '2.119.0', sha256, integrity };
    const { service, source, root } = await createService([active]);
    const result = await service.bootstrapAdapters(request([active], {
      preservedEntries: [{
        id: active.id,
        kind: 'adapter',
        entry: {
          source: 'marketplace',
          package: active.package,
          version: active.version,
          integrity: active.integrity,
          resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/fs-previous'),
          enabled: false,
          marketplaceSource: 'npm',
          marketplaceSourceUrl: sourceUrl,
          signatureStatus: 'unsigned',
          artifactSha256: active.sha256,
        } as MarketplaceAdapterEntry,
      }],
    }));

    expect(source.installed).toEqual([active.package]);
    expect(result.installed).toMatchObject([{ id: active.id, package: active.package, version: active.version }]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      adapters: { [active.id]: { package: active.package, version: active.version, enabled: false } },
    });
  });

  it('rejects a candidate default that would replace a different preserved adapter selection', async () => {
    const active = { id: 'filesystem-storage', package: '@vendor/fs-previous', version: '2.119.0', sha256, integrity };
    const candidateDefault = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([active, candidateDefault]);
    await expect(service.bootstrapAdapters(request([candidateDefault], {
      preservedEntries: [{
        id: active.id, kind: 'adapter',
        entry: {
          source: 'marketplace', package: active.package, version: active.version, integrity: active.integrity,
          resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/fs-previous'), enabled: false,
          marketplaceSource: 'npm', marketplaceSourceUrl: sourceUrl, signatureStatus: 'unsigned', artifactSha256: active.sha256,
        } as MarketplaceAdapterEntry,
      }],
    }))).rejects.toThrow('conflicts with a different preserved user selection');
    expect(source.installed).toEqual([]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  it('updates only release-managed defaults and preserves their disabled state', async () => {
    const previous = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs-old', version: '2.119.0', sha256, integrity };
    const current = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([previous, current]);
    await service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: previous.id,
        kind: 'adapter',
        entry: {
          source: 'marketplace', package: previous.package, version: previous.version, integrity: previous.integrity,
          artifactSha256: previous.sha256, managedBy: 'release-default',
          resolvedPath: createInstallOwnedRelativePath('node_modules/@kb-labs/adapters-fs-old'), enabled: false,
          marketplaceSource: 'npm', marketplaceSourceUrl: sourceUrl, signatureStatus: 'unsigned',
        } as MarketplaceAdapterEntry,
      }],
      adapters: [{ id: current.id, package: current.package, version: current.version, sha256: current.sha256, integrity: current.integrity, source: { kind: 'npm', url: sourceUrl } }],
    }));

    expect(source.installed).toEqual([current.package]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      adapters: { [current.id]: { package: current.package, version: current.version, enabled: false, managedBy: 'release-default', artifactSha256: current.sha256 } },
    });
  });

  it('preserves local Marketplace links without treating them as archive pins', async () => {
    const rawLocalLink = 'packages/adapters/custom-storage';
    if (!isUserOwnedLinkPath(rawLocalLink)) { throw new Error('test local link should be valid'); }
    const localLink = rawLocalLink;
    const { service, source, root } = await createService([], false, { allowLocalPaths: true });
    await fs.mkdir(path.join(root, localLink), { recursive: true });
    await service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: 'custom-storage',
        kind: 'adapter',
        entry: { source: 'local', link: localLink, package: '@custom/storage-adapter', enabled: false },
      }],
    }));

    expect(source.installed).toEqual([]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      adapters: {
        'custom-storage': { source: 'local', link: localLink, package: '@custom/storage-adapter', enabled: false },
      },
    });
  });

  // case: S-343.3
  it('preserves local entries with empty integrity, rejects invalid integrity, and skips missing local links with a warning', async () => {
    const existingLink = 'packages/adapters/live-local';
    const missingLink = 'packages/adapters/deleted-local';
    if (!isUserOwnedLinkPath(existingLink) || !isUserOwnedLinkPath(missingLink)) {
      throw new Error('test local links should be valid');
    }
    const { service, source, root } = await createService([], false, { allowLocalPaths: true });
    await fs.mkdir(path.join(root, existingLink), { recursive: true });

    const entryWithEmptyIntegrity = {
      source: 'local',
      link: existingLink,
      package: '@custom/live-local',
      integrity: '',
      enabled: true,
    } as unknown as MarketplaceAdapterEntry;

    await service.bootstrapAdapters(request([], {
      preservedEntries: [
        { id: 'live-local', kind: 'adapter', entry: entryWithEmptyIntegrity },
        { id: 'deleted-local', kind: 'adapter', entry: { source: 'local', link: missingLink, package: '@custom/deleted-local', enabled: true } },
      ],
    }));

    expect(source.installed).toEqual([]);
    const lock = await readMarketplaceLock(root, new DiagnosticCollector(), 'platform');
    expect(lock?.adapters).toMatchObject({
      'live-local': { source: 'local', link: existingLink, package: '@custom/live-local', enabled: true },
    });
    expect(lock?.adapters?.['live-local']).not.toHaveProperty('integrity');
    expect(lock?.adapters).not.toHaveProperty('deleted-local');

    await expect(service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: 'bad-local',
        kind: 'adapter',
        entry: { source: 'local', link: existingLink, package: '@custom/bad-local', integrity: 'not-an-sri', enabled: true } as unknown as MarketplaceAdapterEntry,
      }],
    }))).rejects.toThrow(/integrity must be a valid sha256 or sha512 SRI value/);
  });

  // case: S-343.3
  it('materializes a relative local link from the active root into the stage root so it survives removal of the outgoing version', async () => {
    const relativeLink = './packages/active-only-local';
    if (!isUserOwnedLinkPath(relativeLink)) { throw new Error('test local link should be valid'); }
    temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-versioned-local-'));
    const activeRoot = path.join(temporaryRoot, 'versions', '2.123.0');
    const stageRoot = path.join(temporaryRoot, 'versions', '2.124.0');
    mutationLockPath = path.join(temporaryRoot, 'state', 'marketplace.lock.guard');
    const activeLocalDir = path.join(activeRoot, relativeLink);
    await fs.mkdir(activeLocalDir, { recursive: true });
    await fs.writeFile(path.join(activeLocalDir, 'package.json'), JSON.stringify({ name: '@custom/active-only-local', version: '1.0.0' }));
    await fs.mkdir(stageRoot, { recursive: true });
    await fs.mkdir(path.dirname(mutationLockPath), { recursive: true });
    await fs.symlink(activeRoot, path.join(temporaryRoot, 'current'), 'dir');
    await fs.writeFile(mutationLockPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });

    const source = new FixtureMarketplaceSource([], new Map());
    const service = new MarketplaceService({
      platformRoot: stageRoot,
      sources: [source],
      logger: new NoOpLogger(),
      allowLocalPaths: true,
      resolveSelectedAdapterSlot: async () => null,
    });

    await service.bootstrapAdapters({
      schema: 'kb.marketplace.bootstrap/v1',
      adapters: [],
      preservedEntries: [{
        id: 'active-only-local',
        kind: 'adapter',
        entry: { source: 'local', link: relativeLink, package: '@custom/active-only-local', enabled: true },
      }],
      sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.124.0', sha256: '1'.repeat(64) }],
      platformRuntimeArtifacts: [],
      platformRuntimeCacheRoot: path.join(path.dirname(mutationLockPath), 'cache'),
      pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
      mutationLock: { path: mutationLockPath, token: mutationToken },
    });

    // Simulate activation and pruning of the outgoing version root.
    await fs.rm(path.join(temporaryRoot, 'current'));
    await fs.symlink(stageRoot, path.join(temporaryRoot, 'current'), 'dir');
    await fs.rm(activeRoot, { recursive: true, force: true });

    const lock = await readMarketplaceLock(stageRoot, new DiagnosticCollector(), 'platform');
    const savedLocal = lock?.adapters?.['active-only-local'];
    expect(savedLocal).toMatchObject({
      source: 'local',
      link: relativeLink,
      package: '@custom/active-only-local',
      enabled: true,
    });
    if (!savedLocal || savedLocal.source !== 'local') {
      throw new Error('expected saved local adapter entry');
    }
    const resolvedPackageJson = JSON.parse(await fs.readFile(path.resolve(stageRoot, savedLocal.link, 'package.json'), 'utf8'));
    expect(resolvedPackageJson).toMatchObject({ name: '@custom/active-only-local', version: '1.0.0' });
  });

  it('serializes competing Marketplace writers across service instances', async () => {
    const pin = { id: 'filesystem-storage', package: 'filesystem-storage', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([pin]);
    const secondService = new MarketplaceService({
      platformRoot: root,
      sources: [source],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    await fs.rm(path.join(root, '.kb', 'v2', 'marketplace.lock.guard'));

    let startInstall: () => void = () => undefined;
    const started = new Promise<void>(resolve => { startInstall = resolve; });
    let unblockFirstInstall: () => void = () => undefined;
    const firstInstallGate = new Promise<void>(resolve => { unblockFirstInstall = resolve; });
    let first = true;
    source.installHook = async () => {
      if (first) { first = false; startInstall(); await firstInstallGate; }
    };
    const firstInstall = service.install({ scope: 'platform' }, [`${pin.package}@${pin.version}`]);
    await started;
    const secondInstall = secondService.install({ scope: 'platform' }, [`${pin.package}@${pin.version}`]);
    await new Promise(resolve => { setTimeout(resolve, 100); });
    expect(source.installed).toEqual([pin.package]);
    unblockFirstInstall();
    await Promise.all([firstInstall, secondInstall]);
    expect(source.installed).toEqual([pin.package, pin.package]);
  });

  it('re-materializes a preserved Marketplace plugin from its exact package pin and retains disabled state', async () => {
    const plugin = { id: '@kb-labs/commit', package: '@vendor/commit-entry', version: '2.119.0', sha256, integrity, kind: 'plugin' as const };
    const { service, source, root } = await createService([plugin]);
    const result = await service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: plugin.id,
        kind: 'plugin',
        entry: {
          source: 'marketplace', package: plugin.package, version: plugin.version, integrity: plugin.integrity,
          primaryKind: 'plugin', provides: ['plugin'],
          resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/commit-entry'), enabled: false,
          marketplaceSource: 'npm', marketplaceSourceUrl: sourceUrl, signatureStatus: 'unsigned', artifactSha256: plugin.sha256,
        } as MarketplaceEntry,
      }],
    }));

    expect(source.installed).toEqual([plugin.package]);
    expect(result.installed).toMatchObject([{ id: plugin.id, kind: 'plugin', package: plugin.package }]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      plugins: { [plugin.id]: { package: plugin.package, version: plugin.version, enabled: false } },
    });
  });

  it('rolls back earlier adapter writes and the Marketplace lock if a later package install fails', async () => {
    const pins = [
      { id: 'adapter-one', package: '@kb-labs/adapter-one', version: '1.0.0', sha256, integrity },
      { id: 'adapter-two', package: '@kb-labs/adapter-two', version: '1.0.0', sha256: '2'.repeat(64), integrity },
    ];
    const { service, source, root } = await createService(pins);
    source.failInstallPackage = pins[1]!.package;

    await expect(service.bootstrapAdapters(request(pins))).rejects.toThrow('fixture package install failed');

    expect(source.installed).toEqual(pins.map(pin => pin.package));
    expect(source.rolledBack).toEqual([pins[0]!.package]);
    expect(source.committed).toEqual([]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  it('rejects a cache root outside the trusted platform shared-state projection', async () => {
    const pin = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity };
    const { service, source, root } = await createService([pin]);
    await expect(service.bootstrapAdapters(request([pin], {
      platformRuntimeCacheRoot: path.join(root, 'attacker-cache'),
    }))).rejects.toThrow('cache root or mutation lease does not match');
    expect(source.installed).toEqual([]);
  });

  it('accepts the install-owned shared cache for a staged version root without a stage cache symlink', async () => {
    const pin = { id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity };
    const { service, source } = await createService([pin], true);
    const result = await service.bootstrapAdapters(request([pin]));
    expect(result.installed).toMatchObject([{ id: pin.id, package: pin.package, version: pin.version }]);
    expect(source.installed).toEqual([pin.package]);
  });

  it('rejects source, package, identity, version, integrity, or pin mismatches before mutation', async () => {
    const pin = {
      id: 'filesystem-storage', package: '@kb-labs/adapters-fs', version: '2.120.1', sha256, integrity,
    };
    const { service, source, root } = await createService([pin]);
    const basePin = request([pin]).adapters[0]!;
    const invalidRequests = [
      request([pin], { adapters: [{ ...basePin, source: { kind: 'npm', url: 'https://other.example.test' } }] }),
      request([pin], { adapters: [{ ...basePin, package: '@kb-labs/wrong-package' }] }),
      request([pin], { adapters: [{ ...basePin, version: '2.120.2' }] }),
      request([pin], { adapters: [{ ...basePin, integrity: 'sha256-wrong' }] }),
      request([pin], { adapters: [{ ...basePin, sha256: 'f'.repeat(64) }] }),
    ];

    for (const invalid of invalidRequests) {
      await expect(service.bootstrapAdapters(invalid)).rejects.toBeDefined();
      expect(source.installed).toEqual([]);
    }

    const mismatchedManifestId = request([pin], { adapters: [{ ...basePin, id: 'wrong-manifest-id' }] });
    await expect(service.bootstrapAdapters(mismatchedManifestId)).rejects.toThrow('declares manifest identity');
    expect(source.installed).toEqual([pin.package]);
    expect(source.rolledBack).toEqual([pin.package]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toBeNull();
  });

  // case: S-023.23
  it('re-materializes a preserved plugin from verified local cache when sourceUrl changed without calling resolveIdentity', async () => {
    const oldSourceUrl = 'http://127.0.0.1:4100';
    const plugin = { id: '@kb-labs/commit', package: '@vendor/commit-entry', version: '2.119.0', sha256, integrity, kind: 'plugin' as const };
    const { service, source, root } = await createService([plugin]);
    const resolveSpy = vi.spyOn(source, 'resolveIdentity').mockRejectedValue(new Error('should not hit upstream network'));
    const verifyArgs: Array<{ offline?: boolean }> = [];
    const installOpts: Array<unknown> = [];
    const origVerify = source.verifyArtifact.bind(source);
    source.verifyArtifact = async (pkg, expectedSha256, options) => {
      verifyArgs.push(options ?? {});
      return origVerify(pkg, expectedSha256);
    };
    const origInstall = source.install.bind(source);
    source.install = async (pkg, targetRoot, opts) => {
      installOpts.push(opts);
      return origInstall(pkg, targetRoot);
    };

    const result = await service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: plugin.id,
        kind: 'plugin',
        entry: {
          source: 'marketplace', package: plugin.package, version: plugin.version, integrity: plugin.integrity,
          primaryKind: 'plugin', provides: ['plugin'],
          resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/commit-entry'), enabled: false,
          marketplaceSource: 'npm', marketplaceSourceUrl: oldSourceUrl, signatureStatus: 'unsigned', artifactSha256: plugin.sha256,
        } as MarketplaceEntry,
      }],
    }));

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(verifyArgs.some(arg => arg.offline === true)).toBe(true);
    expect(installOpts[0]).toMatchObject({ bootstrap: { preferCachedArchive: true } });
    expect(result.installed).toMatchObject([{ id: plugin.id, kind: 'plugin', package: plugin.package }]);
    expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
      plugins: { [plugin.id]: { package: plugin.package, version: plugin.version, enabled: false, marketplaceSourceUrl: oldSourceUrl } },
    });
  });

  // case: S-023.23
  it('fails closed with entity kind and expected vs actual mismatch when local cache misses and upstream metadata differs', async () => {
    const plugin = { id: '@kb-labs/commit', package: '@vendor/commit-entry', version: '2.119.0', sha256, integrity, kind: 'plugin' as const };
    const { service, source } = await createService([plugin]);
    const upstreamIntegrity = `sha512-${Buffer.alloc(64, 9).toString('base64')}`;
    const origVerify = source.verifyArtifact.bind(source);
    source.verifyArtifact = async (pkg, expectedSha256, options) => {
      if (options?.offline) { throw new Error('Verified Marketplace archive is missing from the offline cache.'); }
      return origVerify(pkg, expectedSha256);
    };
    vi.spyOn(source, 'resolveIdentity').mockResolvedValue({
      status: 'found',
      package: { id: plugin.package, version: plugin.version, integrity: upstreamIntegrity, primaryKind: 'plugin' },
    });

    await expect(service.bootstrapAdapters(request([], {
      preservedEntries: [{
        id: plugin.id,
        kind: 'plugin',
        entry: {
          source: 'marketplace', package: plugin.package, version: plugin.version, integrity: plugin.integrity,
          primaryKind: 'plugin', provides: ['plugin'],
          resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/commit-entry'), enabled: true,
          marketplaceSource: 'npm', marketplaceSourceUrl: sourceUrl, signatureStatus: 'unsigned', artifactSha256: plugin.sha256,
        } as MarketplaceEntry,
      }],
    }))).rejects.toThrow(new RegExp(`Resolved plugin metadata does not match the candidate pin for ${plugin.package}@${plugin.version}.*integrity: expected ${plugin.integrity.replaceAll('+', '\\+')}, got ${upstreamIntegrity.replaceAll('+', '\\+')}`));
  });

  // case: S-023.23
  it('enforces Registry keyFingerprint and Ed25519 signature when preserved registry plugin uses local cache', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const otherPubPem = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const regUrl = 'https://registry.example.test';
    const regArchive = Buffer.from('signed plugin archive');
    const regIntegrity = `sha256-${crypto.createHash('sha256').update(regArchive).digest('base64')}`;
    const regSha256 = crypto.createHash('sha256').update(regArchive).digest('hex');
    const subject = 'kb-labs/commit';
    const version = '2.120.0';
    const pkgName = '@kb-labs/commit';
    const payload = Buffer.from(JSON.stringify({ integrity: regIntegrity, pkg: `${subject}@${version}` }));
    const signature = {
      algorithm: 'ed25519' as const,
      value: crypto.sign(null, payload, privateKey).toString('base64'),
      signer: 'kb-labs-platform',
      signedAt: '2026-12-28T00:00:00.000Z',
      verifiedChecks: ['integrity'],
    };
    const pubFingerprint = `sha256-${crypto.createHash('sha256').update(pubPem).digest('hex')}`;

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-reg-cache-'));
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    await fs.mkdir(path.dirname(guardPath), { recursive: true });
    await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });
    const packageRoot = path.join(root, 'source-packages', pkgName);
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: pkgName, version, kb: { manifest: './kb.plugin.json' } }));
    await fs.writeFile(path.join(packageRoot, 'kb.plugin.json'), JSON.stringify({ schema: 'kb.plugin/3', id: pkgName, version }));

    const makeRegistrySource = (verificationKey: string, overrideUrl = regUrl): MarketplaceSource => ({
      kind: 'registry',
      sourceUrl: overrideUrl,
      verificationKey,
      resolveIdentity: async () => { throw new Error('must not call resolveIdentity on cache hit'); },
      verifyArtifact: async (_pkg, expectedSha256, options) => {
        if (!options?.offline || expectedSha256 !== regSha256) { throw new Error('expected offline cache verification'); }
      },
      verifyBootstrapStage: async () => {},
      resolve: async () => { throw new Error('unused'); },
      install: async (pkg) => ({ id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity, artifactSha256: regSha256 }),
      ...({ supportsMixedOfflineBatch: true } as object),
      installBatch: async (items) => items.map(({ pkg }) => ({ id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity, artifactSha256: regSha256 })),
      commitInstall: async () => {},
      rollbackInstall: async () => {},
      remove: async () => {},
    });

    const preservedRegistryEntry: MarketplaceBootstrapRequest['preservedEntries'] = [{
      id: pkgName,
      kind: 'plugin',
      entry: {
        source: 'marketplace', package: pkgName, version, integrity: regIntegrity, artifactSha256: regSha256,
        primaryKind: 'plugin', provides: ['plugin'],
        resolvedPath: createInstallOwnedRelativePath(`node_modules/${pkgName}`), enabled: true,
        marketplaceSource: 'registry', marketplaceSourceUrl: regUrl, marketplaceSourceChannel: 'ordered',
        marketplaceSourceKeyFingerprint: pubFingerprint, marketplaceSignatureSubject: subject,
        signature, signatureStatus: 'verified',
      } as MarketplaceEntry,
    }];

    try {
      // Mismatched signing key fingerprint fails closed.
      const wrongKeyService = new MarketplaceService({
        platformRoot: root,
        sources: [makeRegistrySource(otherPubPem)],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      await expect(wrongKeyService.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [],
        preservedEntries: preservedRegistryEntry,
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: '1'.repeat(64) }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: path.join(path.dirname(guardPath), 'cache'),
        pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
        mutationLock: { path: guardPath, token: mutationToken },
      })).rejects.toThrow('Configured Registry key does not match preserved provenance');

      // Different Registry URL fails closed even when key matches and cached archive exists (P0-2).
      const crossUrlService = new MarketplaceService({
        platformRoot: root,
        sources: [makeRegistrySource(pubPem, 'https://mirror-registry.example.test')],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      await expect(crossUrlService.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [],
        preservedEntries: preservedRegistryEntry,
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: '1'.repeat(64) }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: path.join(path.dirname(guardPath), 'cache'),
        pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
        mutationLock: { path: guardPath, token: mutationToken },
      })).rejects.toThrow('Configured source does not match candidate pin');

      // Matching URL + matching key + cached archive succeeds without hitting resolveIdentity.
      const validService = new MarketplaceService({
        platformRoot: root,
        sources: [makeRegistrySource(pubPem, regUrl)],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      const ok = await validService.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [],
        preservedEntries: preservedRegistryEntry,
        sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: '1'.repeat(64) }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: path.join(path.dirname(guardPath), 'cache'),
        pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
        mutationLock: { path: guardPath, token: mutationToken },
      });
      expect(ok.installed).toMatchObject([{ id: pkgName, signatureStatus: 'verified' }]);
      expect(await readMarketplaceLock(root, new DiagnosticCollector(), 'platform')).toMatchObject({
        plugins: { [pkgName]: { marketplaceSourceUrl: regUrl, signatureStatus: 'verified' } },
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-054.26
  it('uses installBatch once when multiple pins share a batch-capable source and rolls back on failure', async () => {
    const first: FixturePin = { id: 'alpha', package: '@kb-labs/adapters-alpha', version: '1.0.0', sha256, integrity };
    const second: FixturePin = { id: 'beta', package: '@kb-labs/adapters-beta', version: '1.0.0', sha256, integrity };
    const { service, source, root } = await createService([first, second]);

    const batchCalls: string[][] = [];
    source.installBatch = async (items) => {
      batchCalls.push(items.map(item => item.pkg.id));
      const results: InstalledPackage[] = [];
      for (const item of items) {
        const res = await source.install(item.pkg, root, item.opts);
        results.push(res);
      }
      return results;
    };

    const result = await service.bootstrapAdapters(request([first, second]));
    expect(batchCalls).toEqual([['@kb-labs/adapters-alpha', '@kb-labs/adapters-beta']]);
    expect(result.installed.map(entry => entry.id)).toEqual(['alpha', 'beta']);
    expect(source.committed).toEqual(['@kb-labs/adapters-alpha', '@kb-labs/adapters-beta']);
    expect(source.rolledBack).toEqual([]);

    const lock = await readMarketplaceLock(root, new DiagnosticCollector(), 'platform');
    expect(Object.keys(lock?.adapters ?? {}).sort()).toEqual(['alpha', 'beta']);

    // Verify rollback runs cleanly when stage verification fails after batch install.
    source.committed.length = 0;
    source.rolledBack.length = 0;
    source.failStageVerification = true;
    await expect(service.bootstrapAdapters(request([first, second]))).rejects.toThrow('fixture staged graph verification failed');
    expect(source.rolledBack.sort()).toEqual(['@kb-labs/adapters-alpha', '@kb-labs/adapters-beta']);
    expect(source.committed).toEqual([]);
  });

  // case: S-339.1
  it('verifies Ed25519 signature and persists key fingerprint for fresh Registry release-default adapters', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pubFingerprint = `sha256-${crypto.createHash('sha256').update(pubPem).digest('hex')}`;
    const regUrl = 'https://registry.example.test';
    const regArchive = Buffer.from('signed release default adapter');
    const regIntegrity = `sha256-${crypto.createHash('sha256').update(regArchive).digest('base64')}`;
    const regSha256 = crypto.createHash('sha256').update(regArchive).digest('hex');
    const adapterId = '@kb-labs/adapter-fs';
    const pkgName = '@kb-labs/adapters-fs';
    const version = '2.124.0';
    const payload = Buffer.from(JSON.stringify({ integrity: regIntegrity, pkg: `${adapterId}@${version}` }));
    const signature = {
      algorithm: 'ed25519' as const,
      value: crypto.sign(null, payload, privateKey).toString('base64'),
      signer: 'kb-labs-platform',
      signedAt: '2026-12-28T00:00:00.000Z',
      verifiedChecks: ['integrity'],
    };

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-reg-default-'));
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    await fs.mkdir(path.dirname(guardPath), { recursive: true });
    await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });
    const packageRoot = path.join(root, 'source-packages', pkgName);
    await fs.mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: pkgName, version, kb: { adapter: { manifest: './dist/adapter-manifest.js' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'dist', 'adapter-manifest.js'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: adapterId, name: adapterId, version,
      type: 'core', implements: 'ITestAdapter', networkRequired: false,
    })};`);

    const makeSource = (sig = signature, key: string | undefined = pubPem): MarketplaceSource => ({
      kind: 'registry',
      sourceUrl: regUrl,
      verificationKey: key,
      resolveIdentity: async (identity) => {
        if (identity !== `${adapterId}@${version}`) { return { status: 'not-found-unowned' }; }
        return {
          status: 'found',
          package: {
            id: pkgName, canonicalIdentity: adapterId, signatureSubject: adapterId,
            version, integrity: regIntegrity, primaryKind: 'adapter', signature: sig,
          },
        };
      },
      verifyArtifact: async (_pkg, expectedSha256) => {
        if (expectedSha256 !== regSha256) { throw new Error('sha256 mismatch'); }
      },
      verifyBootstrapStage: async () => {},
      resolve: async () => { throw new Error('unused'); },
      install: async (pkg) => ({ id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity, artifactSha256: regSha256 }),
      ...({ supportsMixedOfflineBatch: true } as object),
      installBatch: async (items) => items.map(({ pkg }) => ({ id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity, artifactSha256: regSha256 })),
      commitInstall: async () => {},
      rollbackInstall: async () => {},
      remove: async () => {},
    });

    const bootstrapReq: MarketplaceBootstrapRequest = {
      schema: 'kb.marketplace.bootstrap/v1',
      adapters: [{
        id: adapterId, package: pkgName, version, sha256: regSha256, integrity: regIntegrity,
        source: { kind: 'registry', url: regUrl },
      }],
      sealedArtifacts: [{ package: '@kb-labs/platform-core', version, sha256: '1'.repeat(64) }],
      platformRuntimeArtifacts: [],
      platformRuntimeCacheRoot: path.join(path.dirname(guardPath), 'cache'),
      pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
      mutationLock: { path: guardPath, token: mutationToken },
    };

    try {
      const validService = new MarketplaceService({
        platformRoot: root,
        sources: [makeSource()],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      const result = await validService.bootstrapAdapters(bootstrapReq);
      expect(result.installed).toMatchObject([{ id: adapterId, signatureStatus: 'verified', managedBy: 'release-default' }]);
      const lock = await readMarketplaceLock(root, new DiagnosticCollector(), 'platform');
      expect(lock?.adapters?.[adapterId]).toMatchObject({
        marketplaceSource: 'registry',
        marketplaceSourceUrl: regUrl,
        marketplaceSourceChannel: 'ordered',
        marketplaceSourceKeyFingerprint: pubFingerprint,
        signatureStatus: 'verified',
        managedBy: 'release-default',
      });

      const badSigService = new MarketplaceService({
        platformRoot: root,
        sources: [makeSource({
          algorithm: 'ed25519',
          value: Buffer.alloc(64, 1).toString('base64'),
          signer: 'kb-labs-platform',
          signedAt: '2026-12-28T00:00:00.000Z',
          verifiedChecks: ['integrity'],
        })],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      await expect(badSigService.bootstrapAdapters(bootstrapReq)).rejects.toThrow();

      // Unsigned third-party Registry release-default adapter must be rejected before installation.
      const thirdPartyId = '@vendor/adapter-custom';
      const thirdPartyPkg = '@vendor/adapter-custom';
      const unsignedSource: MarketplaceSource = {
        kind: 'registry',
        sourceUrl: regUrl,
        verificationKey: pubPem,
        resolveIdentity: async (identity) => {
          if (identity !== `${thirdPartyId}@${version}`) { return { status: 'not-found-unowned' }; }
          return {
            status: 'found',
            package: {
              id: thirdPartyPkg, canonicalIdentity: thirdPartyId,
              version, integrity: regIntegrity, primaryKind: 'adapter',
            },
          };
        },
        verifyArtifact: async () => {},
        verifyBootstrapStage: async () => {},
        resolve: async () => { throw new Error('unused'); },
        install: async () => { throw new Error('unsigned registry default must not install'); },
        commitInstall: async () => {},
        rollbackInstall: async () => {},
        remove: async () => {},
      };
      const unsignedService = new MarketplaceService({
        platformRoot: root,
        sources: [unsignedSource],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });
      await expect(unsignedService.bootstrapAdapters({
        ...bootstrapReq,
        adapters: [{
          id: thirdPartyId, package: thirdPartyPkg, version, sha256: regSha256, integrity: regIntegrity,
          source: { kind: 'registry', url: regUrl },
        }],
      })).rejects.toThrow(/must have a verified Ed25519 signature/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-023.23
  it('refuses cross-URL loopback npm migration on cache miss without explicit source policy', async () => {
    const loopbackUrl = 'http://127.0.0.1:4873';
    const plugin = { id: '@kb-labs/commit', package: '@vendor/commit-entry', version: '2.123.0', sha256, integrity, kind: 'plugin' as const };
    const { service, source } = await createService([plugin]);

    const origVerify = source.verifyArtifact.bind(source);
    const resolveSpy = vi.spyOn(source, 'resolveIdentity');
    source.verifyArtifact = async (pkg, expectedSha256, options) => {
      if (options?.offline) { throw new Error('offline cache miss'); }
      return origVerify(pkg, expectedSha256);
    };

    const preservedEntry = [{
      id: plugin.id,
      kind: 'plugin' as const,
      entry: {
        source: 'marketplace', package: plugin.package, version: plugin.version, integrity: plugin.integrity,
        primaryKind: 'plugin', provides: ['plugin'],
        resolvedPath: createInstallOwnedRelativePath('node_modules/@vendor/commit-entry'), enabled: false,
        marketplaceSource: 'npm', marketplaceSourceUrl: loopbackUrl, signatureStatus: 'unsigned', artifactSha256: plugin.sha256,
      } as MarketplaceEntry,
    }];

    // Loopback original source URL refuses cross-URL migration on cache miss (no hostname heuristic).
    await expect(service.bootstrapAdapters(request([], { preservedEntries: preservedEntry })))
      .rejects.toThrow(/missing from the local cache and the configured source URL differs/);
    expect(resolveSpy).not.toHaveBeenCalled();

    // Non-loopback original source URL also refuses fallback on cache miss.
    await expect(service.bootstrapAdapters(request([], {
      preservedEntries: [{
        ...preservedEntry[0]!,
        entry: { ...preservedEntry[0]!.entry, marketplaceSourceUrl: 'https://other-registry.example.test/npm' } as MarketplaceEntry,
      }],
    }))).rejects.toThrow(/missing from the local cache and the configured source URL differs/);
    expect(resolveSpy).not.toHaveBeenCalled();

    // Corrupt cached archive or I/O error must propagate without contacting replacement npm source.
    source.verifyArtifact = async (_pkg, _expectedSha256, options) => {
      if (options?.offline) { throw new Error('Verified Marketplace archive failed SHA-256 verification.'); }
      return origVerify(_pkg, _expectedSha256);
    };
    await expect(service.bootstrapAdapters(request([], { preservedEntries: preservedEntry })))
      .rejects.toThrow(/failed SHA-256 verification/);
    expect(resolveSpy).not.toHaveBeenCalled();

    source.verifyArtifact = async (_pkg, _expectedSha256, options) => {
      if (options?.offline) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return origVerify(_pkg, _expectedSha256);
    };
    await expect(service.bootstrapAdapters(request([], { preservedEntries: preservedEntry })))
      .rejects.toThrow(/permission denied/);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  // case: S-468.10
  it('runs one offline batch pass across mixed Registry and npm sources and rejects cross-source collisions', async () => {
    const regUrl = 'https://registry.example.test';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mixed-offline-'));
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    await fs.mkdir(path.dirname(guardPath), { recursive: true });
    await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const regPkg = '@kb-labs/adapters-reg';
    const npmPkg = '@kb-labs/adapters-npm';
    const regArchive = Buffer.from('registry-adapter-bytes');
    const regIntegrity = `sha256-${crypto.createHash('sha256').update(regArchive).digest('base64')}`;
    const regSha256 = crypto.createHash('sha256').update(regArchive).digest('hex');
    const regSubject = 'kb-labs/reg-adapter';
    const payload = Buffer.from(JSON.stringify({ integrity: regIntegrity, pkg: `${regSubject}@1.0.0` }));
    const sig = {
      algorithm: 'ed25519' as const,
      value: crypto.sign(null, payload, privateKey).toString('base64'),
      signer: 'kb-labs-platform',
      signedAt: '2026-12-28T00:00:00.000Z',
      verifiedChecks: ['integrity'],
    };

    const batchCalls: string[][] = [];
    const installPkg = async (pkg: ResolvedPackage): Promise<InstalledPackage> => {
      const pkgRoot = path.join(root, 'node_modules', ...pkg.id.split('/'));
      await fs.mkdir(pkgRoot, { recursive: true });
      await fs.writeFile(path.join(pkgRoot, 'package.json'), JSON.stringify({
        name: pkg.id,
        version: pkg.version,
        kb: { adapter: { id: pkg.id === regPkg ? 'reg-adapter' : 'npm-adapter' } },
      }));
      return { id: pkg.id, version: pkg.version, packageRoot: pkgRoot, integrity: pkg.integrity, artifactSha256: pkg.id === regPkg ? regSha256 : sha256 };
    };

    const regSource: MarketplaceSource = {
      kind: 'registry',
      sourceUrl: regUrl,
      verificationKey: pubPem,
      resolveIdentity: async () => ({ status: 'not-found-unowned' }),
      resolve: async () => { throw new Error('unused offline'); },
      verifyArtifact: async () => undefined,
      install: installPkg,
      verifyBootstrapStage: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
    };
    const npmSource: MarketplaceSource & { supportsMixedOfflineBatch: boolean } = {
      kind: 'npm',
      sourceUrl,
      supportsMixedOfflineBatch: true,
      resolveIdentity: async () => ({ status: 'not-found-unowned' }),
      resolve: async () => { throw new Error('unused offline'); },
      verifyArtifact: async () => undefined,
      install: installPkg,
      installBatch: async (items) => {
        batchCalls.push(items.map(i => i.pkg.id));
        const out: InstalledPackage[] = [];
        for (const item of items) { out.push(await installPkg(item.pkg)); }
        return out;
      },
      verifyBootstrapStage: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
    };

    try {
      const service = new MarketplaceService({
        platformRoot: root,
        sources: [regSource, npmSource],
        strategies: [{
          kind: 'adapter',
          detectKind: async () => 'adapter',
          resolveId: async (pkgRoot) => JSON.parse(await fs.readFile(path.join(pkgRoot, 'package.json'), 'utf8')).kb.adapter.id,
          extractProvides: async () => ['adapter'],
        }],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });

      const baseReq = {
        schema: 'kb.marketplace.bootstrap/v1' as const,
        sealedArtifacts: [{ package: '@kb-labs/core-platform', version: '1.0.0', sha256 }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: path.join(root, '.kb', 'v2', 'cache'),
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: true, cacheDir: path.join(root, 'cache'), storeDir: path.join(root, 'store') },
        mutationLock: { path: guardPath, token: mutationToken },
      };

      // Cross-source collision must fail closed before batch install runs.
      await expect(service.bootstrapAdapters({
        ...baseReq,
        adapters: [
          { id: 'reg-adapter', package: regPkg, version: '1.0.0', sha256: regSha256, integrity: regIntegrity, source: { kind: 'registry', url: regUrl } },
          { id: 'npm-adapter', package: regPkg, version: '1.0.0', sha256, integrity, source: { kind: 'npm', url: sourceUrl } },
        ],
      })).rejects.toThrow(/registry vs npm/);
      expect(batchCalls).toEqual([]);

      // Mixed offline batch with preserved Registry entry + npm adapter executes ONE batch pass.
      const res = await service.bootstrapAdapters({
        ...baseReq,
        adapters: [
          { id: 'npm-adapter', package: npmPkg, version: '1.0.0', sha256, integrity, source: { kind: 'npm', url: sourceUrl } },
        ],
        preservedEntries: [{
          id: 'reg-adapter',
          kind: 'adapter',
          entry: {
            source: 'marketplace',
            package: regPkg,
            version: '1.0.0',
            integrity: regIntegrity,
            artifactSha256: regSha256,
            marketplaceSource: 'registry',
            marketplaceSourceUrl: regUrl,
            marketplaceSourceChannel: 'ordered',
            marketplaceSourceKeyFingerprint: `sha256-${crypto.createHash('sha256').update(pubPem).digest('hex')}`,
            marketplaceSignatureSubject: regSubject,
            resolvedPath: 'node_modules/@kb-labs/adapters-reg',
            signatureStatus: 'verified',
            signature: sig,
            enabled: true,
          } as MarketplaceAdapterEntry,
        }],
      });
      expect(batchCalls).toEqual([[npmPkg, regPkg]]);
      expect(res.installed.map(entry => entry.id)).toEqual(['npm-adapter', 'reg-adapter']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // case: S-468.11
  it('emits bounded redacted kb.marketplace.bootstrap-progress/v1 NDJSON lines with heartbeat', async () => {
    const lines: string[] = [];
    const emitter = createBootstrapProgressEmitter(3, {
      opId: 'op-secret\nTOKEN=supersecretvalue',
      heartbeatMs: 25,
      write: (line) => { lines.push(line); },
    });
    try {
      emitter.emit('prepare', 'mixed', 0, 'started');
      await new Promise((resolve) => { setTimeout(resolve, 65); });
      emitter.emit('complete', 'mixed', 3, 'ok');
    } finally {
      emitter.stop();
    }
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(line.endsWith('\n')).toBe(true);
      expect(line).not.toContain('supersecretvalue');
      const parsed = JSON.parse(line) as { schema: string; status: string };
      expect(parsed.schema).toBe('kb.marketplace.bootstrap-progress/v1');
    }
    expect(lines.some(l => JSON.parse(l).status === 'heartbeat')).toBe(true);
  });

  // case: S-468.10
  it('separates online acquisition (preMaterializeArtifact) from mandatory single-pass --offline resolution and rejects preserved local entries when allowLocalPaths is false', async () => {
    const regUrl = 'https://registry.example.test';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-online-acq-offline-res-'));
    const guardPath = path.join(root, '.kb', 'v2', 'marketplace.lock.guard');
    await fs.mkdir(path.dirname(guardPath), { recursive: true });
    await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: mutationToken, pid: process.pid }), { mode: 0o600 });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const regPkg = '@kb-labs/adapters-reg-online';
    const npmPkg = '@kb-labs/adapters-npm-online';
    const regSubject = 'kb-labs/reg-online';
    const regArchive = Buffer.from('online-registry-adapter-bytes');
    const regIntegrity = `sha256-${crypto.createHash('sha256').update(regArchive).digest('base64')}`;
    const regSha256 = crypto.createHash('sha256').update(regArchive).digest('hex');
    const payload = Buffer.from(JSON.stringify({ integrity: regIntegrity, pkg: `${regSubject}@1.0.0` }));
    const sig = {
      algorithm: 'ed25519' as const,
      value: crypto.sign(null, payload, privateKey).toString('base64'),
      signer: 'kb-labs-platform',
      signedAt: '2026-12-28T00:00:00.000Z',
      verifiedChecks: ['integrity'],
    };

    const preMaterialized: Array<{ source: string; pkg: string; offline?: boolean; cacheRoot: string }> = [];
    const batchInvocations: Array<{ ids: string[]; offlines: boolean[]; preferCached: boolean[] }> = [];
    const installPkg = async (pkg: ResolvedPackage): Promise<InstalledPackage> => {
      const pkgRoot = path.join(root, 'node_modules', ...pkg.id.split('/'));
      await fs.mkdir(pkgRoot, { recursive: true });
      await fs.writeFile(path.join(pkgRoot, 'package.json'), JSON.stringify({
        name: pkg.id,
        version: pkg.version,
        kb: { adapter: { id: pkg.id === regPkg ? 'reg-online' : 'npm-online' } },
      }));
      return { id: pkg.id, version: pkg.version, packageRoot: pkgRoot, integrity: pkg.integrity, artifactSha256: pkg.id === regPkg ? regSha256 : sha256 };
    };

    const regSource: MarketplaceSource & { preMaterializeArtifact: (pkg: ResolvedPackage, expectedSha256: string, opts: { platformRuntimeCacheRoot: string; offline?: boolean }) => Promise<string> } = {
      kind: 'registry',
      sourceUrl: regUrl,
      verificationKey: pubPem,
      resolveIdentity: async () => ({
        status: 'found',
        package: {
          id: regPkg, canonicalIdentity: 'reg-online', version: '1.0.0', integrity: regIntegrity,
          source: 'marketplace', primaryKind: 'adapter', signature: sig, signatureSubject: regSubject,
        },
      }),
      resolve: async () => { throw new Error('unused'); },
      verifyArtifact: async () => undefined,
      preMaterializeArtifact: async (pkg, expectedSha256, opts) => {
        preMaterialized.push({ source: 'registry', pkg: pkg.id, offline: opts.offline, cacheRoot: opts.platformRuntimeCacheRoot });
        return path.join(opts.platformRuntimeCacheRoot, 'marketplace', 'packages', `${expectedSha256}.tgz`);
      },
      install: installPkg,
      verifyBootstrapStage: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
    };

    const npmSource: MarketplaceSource & { supportsMixedOfflineBatch: boolean; preMaterializeArtifact: (pkg: ResolvedPackage, expectedSha256: string, opts: { platformRuntimeCacheRoot: string; offline?: boolean }) => Promise<string> } = {
      kind: 'npm',
      sourceUrl,
      supportsMixedOfflineBatch: true,
      resolveIdentity: async () => ({
        status: 'found',
        package: { id: npmPkg, version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'adapter' },
      }),
      resolve: async () => { throw new Error('unused'); },
      verifyArtifact: async () => undefined,
      preMaterializeArtifact: async (pkg, expectedSha256, opts) => {
        preMaterialized.push({ source: 'npm', pkg: pkg.id, offline: opts.offline, cacheRoot: opts.platformRuntimeCacheRoot });
        return path.join(opts.platformRuntimeCacheRoot, 'marketplace', 'packages', `${expectedSha256}.tgz`);
      },
      install: installPkg,
      installBatch: async (items) => {
        batchInvocations.push({
          ids: items.map(i => i.pkg.id),
          offlines: items.map(i => Boolean(i.opts?.bootstrap?.pnpm.offline)),
          preferCached: items.map(i => Boolean(i.opts?.bootstrap?.preferCachedArchive)),
        });
        const out: InstalledPackage[] = [];
        for (const item of items) { out.push(await installPkg(item.pkg)); }
        return out;
      },
      verifyBootstrapStage: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
    };

    try {
      const cacheRoot = path.join(root, '.kb', 'v2', 'cache');
      const service = new MarketplaceService({
        platformRoot: root,
        sources: [regSource, npmSource],
        allowLocalPaths: false,
        strategies: [{
          kind: 'adapter',
          detectKind: async () => 'adapter',
          resolveId: async (pkgRoot) => JSON.parse(await fs.readFile(path.join(pkgRoot, 'package.json'), 'utf8')).kb.adapter.id,
          extractProvides: async () => ['adapter'],
        }],
        logger: new NoOpLogger(),
        resolveSelectedAdapterSlot: async () => null,
      });

      // Online bootstrap (offline: false) MUST pre-materialize both sources and run ONE --offline batch pass.
      const res = await service.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [
          { id: 'reg-online', package: regPkg, version: '1.0.0', sha256: regSha256, integrity: regIntegrity, source: { kind: 'registry', url: regUrl } },
          { id: 'npm-online', package: npmPkg, version: '1.0.0', sha256, integrity, source: { kind: 'npm', url: sourceUrl } },
        ],
        sealedArtifacts: [{ package: '@kb-labs/core-platform', version: '1.0.0', sha256 }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: cacheRoot,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir: path.join(root, 'cache'), storeDir: path.join(root, 'store') },
        mutationLock: { path: guardPath, token: mutationToken },
      });

      expect(preMaterialized).toEqual([
        { source: 'registry', pkg: regPkg, offline: false, cacheRoot },
        { source: 'npm', pkg: npmPkg, offline: false, cacheRoot },
      ]);
      expect(batchInvocations).toEqual([
        { ids: [regPkg, npmPkg], offlines: [false, false], preferCached: [true, true] },
      ]);
      expect(res.installed.map(entry => entry.id)).toEqual(['reg-online', 'npm-online']);

      // Registry-only online bootstrap (1 item, zero npm items) MUST ALSO pre-materialize
      // and route through ONE --offline installBatch pass without calling registrySource.install.
      preMaterialized.length = 0;
      batchInvocations.length = 0;
      await fs.rm(path.join(root, '.kb', 'marketplace.lock'), { force: true });
      const regOnlyInstall = vi.spyOn(regSource, 'install');
      const regOnlyRes = await service.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [
          { id: 'reg-online', package: regPkg, version: '1.0.0', sha256: regSha256, integrity: regIntegrity, source: { kind: 'registry', url: regUrl } },
        ],
        sealedArtifacts: [{ package: '@kb-labs/core-platform', version: '1.0.0', sha256 }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: cacheRoot,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir: path.join(root, 'cache'), storeDir: path.join(root, 'store') },
        mutationLock: { path: guardPath, token: mutationToken },
      });
      expect(preMaterialized).toEqual([{ source: 'registry', pkg: regPkg, offline: false, cacheRoot }]);
      expect(batchInvocations).toEqual([{ ids: [regPkg], offlines: [false], preferCached: [true] }]);
      expect(regOnlyInstall).not.toHaveBeenCalled();
      expect(regOnlyRes.installed.map(entry => entry.id)).toEqual(['reg-online']);

      // Preserved source: 'local' MUST fail closed when allowLocalPaths is false.
      const localDir = path.join(root, 'packages', 'local-plugin');
      await fs.mkdir(localDir, { recursive: true });
      const localLink = 'packages/local-plugin';
      if (!isUserOwnedLinkPath(localLink)) { throw new Error('test local link should be valid'); }
      await expect(service.bootstrapAdapters({
        schema: 'kb.marketplace.bootstrap/v1',
        adapters: [],
        preservedEntries: [{
          id: 'local-plugin',
          kind: 'adapter',
          entry: { source: 'local', link: localLink, package: '@custom/local-plugin', enabled: true },
        }],
        sealedArtifacts: [{ package: '@kb-labs/core-platform', version: '1.0.0', sha256 }],
        platformRuntimeArtifacts: [],
        platformRuntimeCacheRoot: cacheRoot,
        pnpm: { node: process.execPath, script: path.join(root, 'pnpm.cjs'), corepackHome: path.join(root, 'corepack'), offline: false, cacheDir: path.join(root, 'cache'), storeDir: path.join(root, 'store') },
        mutationLock: { path: guardPath, token: mutationToken },
      })).rejects.toThrow(/outside local deployment topology/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
