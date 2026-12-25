import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { addToMarketplaceLock, createMarketplaceEntry, readMarketplaceLock, DiagnosticCollector } from '@kb-labs/core-discovery';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { loadAdapterManifest } from '@kb-labs/core-platform';
import type { MarketplaceSource, ResolvedPackage, InstalledPackage } from '@kb-labs/marketplace-contracts';
import { MarketplaceService } from '../marketplace-service.js';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

describe('Registry adapter installation', () => {
  let root: string | undefined;

  afterEach(async () => {
    if (root) { await fs.rm(root, { recursive: true, force: true }); root = undefined; }
  });

  // case: S-338.3, S-338.7
  it('installs the Registry canonical adapter identity at platform scope', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-canonical-adapter-'));
    const packageName = '@vendor/adapter-artifact';
    const canonicalIdentity = '@kb-labs/adapters-cache';
    const version = '1.2.0';
    const packageRoot = path.join(root, 'artifact');
    await fs.mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: packageName,
      version,
      type: 'module',
      kb: { adapter: { manifest: './dist/manifest.js' } },
    }));
    await fs.writeFile(path.join(packageRoot, 'dist/index.js'), 'export {};');
    await fs.writeFile(path.join(packageRoot, 'dist/manifest.js'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1',
      manifestVersion: '1.0.0',
      id: canonicalIdentity,
      name: 'Cache adapter',
      version,
      type: 'core',
      implements: 'ITestAdapter',
      networkRequired: false,
    })};`);

    const integrity = `sha256-${createHash('sha256').update('artifact bytes').digest('base64')}`;
    const signatureSubject = `adapter-author/${packageName}`;
    const resolved: ResolvedPackage = {
      id: packageName,
      canonicalIdentity,
      version,
      integrity,
      primaryKind: 'adapter',
      source: 'marketplace',
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: sign(null, Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })), keys.privateKey).toString('base64'),
        signer: 'test',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: [],
      },
    };
    const source: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: publicKey,
      resolveIdentity: vi.fn(async () => ({ status: 'found' as const, package: resolved })),
      resolve: vi.fn(async () => resolved),
      install: vi.fn(async (): Promise<InstalledPackage> => ({
        id: packageName, version, packageRoot, integrity,
        artifactSha256: createHash('sha256').update('artifact bytes').digest('hex'),
      })),
      remove: vi.fn(async () => undefined),
      commitInstall: vi.fn(async () => undefined),
      rollbackInstall: vi.fn(async () => undefined),
    };
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [source],
      registryCatalog: {
        registryUrl: 'https://registry.example.test',
        listPackages: async () => [],
        getPackage: async () => null,
      },
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    const result = await service.installAdapter(`${canonicalIdentity}@${version}`);
    const lock = await readMarketplaceLock(root, new DiagnosticCollector());

    expect(result).toMatchObject({ scope: 'platform', installed: [{
      id: canonicalIdentity,
      version,
      primaryKind: 'adapter',
      source: 'registry',
      signatureStatus: 'verified',
    }] });
    expect(lock?.adapters?.[canonicalIdentity]).toMatchObject({
      version,
      integrity,
      resolvedPath: './artifact',
      signatureStatus: 'verified',
      marketplaceSourceUrl: 'https://registry.example.test',
      marketplaceSourceChannel: 'catalog',
      marketplaceSourceKeyFingerprint: `sha256-${createHash('sha256').update(publicKey).digest('hex')}`,
    });
    expect(lock?.adapters?.[packageName]).toBeUndefined();
    expect(source.install).toHaveBeenCalledWith(expect.objectContaining({ id: packageName, canonicalIdentity }), root, undefined);
  });

  // case: S-338.4, S-338.6
  it('rejects a plugin package or an untrusted source before mutating platform state', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-invalid-adapter-'));
    const packageId = '@kb-labs/test-plugin';
    const install = vi.fn(async (): Promise<InstalledPackage> => ({
      id: packageId, version: '1.0.0', packageRoot: root!, integrity: 'sha256-test',
    }));
    const registry: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: publicKey,
      resolveIdentity: async (): Promise<{ status: 'found'; package: ResolvedPackage }> => ({
        status: 'found',
        package: {
          id: packageId,
          canonicalIdentity: packageId,
          version: '1.0.0',
          integrity: 'sha256-test',
          primaryKind: 'plugin',
          source: 'marketplace',
        },
      }),
      resolve: async (): Promise<ResolvedPackage> => ({
        id: packageId, canonicalIdentity: packageId, version: '1.0.0', integrity: 'sha256-test',
        primaryKind: 'plugin', source: 'marketplace',
      }),
      install,
      remove: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
    };
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [registry],
      registryCatalog: {
        registryUrl: 'https://registry.example.test',
        listPackages: async () => [],
        getPackage: async () => null,
      },
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    await expect(service.installAdapter(packageId)).rejects.toMatchObject({ code: 'MARKETPLACE_NOT_AN_ENTITY' });
    expect(install).not.toHaveBeenCalled();

    const noRegistry = new MarketplaceService({
      platformRoot: root,
      sources: [],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    await expect(noRegistry.installAdapter(packageId)).rejects.toMatchObject({ envelope: { code: 'KB_CONFIG_INVALID' } });
    expect(await readMarketplaceLock(root, new DiagnosticCollector())).toBeNull();
  });

  // case: S-268.1
  it('enforces canonicalIdentity instead of artifact package name during ordered registry install', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-ordered-canonical-'));
    const packageName = '@vendor/plugin-artifact';
    const canonicalIdentity = '@kb-labs/ordered-plugin';
    const version = '1.0.0';
    const packageRoot = path.join(root, 'artifact');
    await fs.mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: packageName,
      version,
      type: 'module',
      kbLabs: { manifest: './kb.plugin.json' },
    }));
    await fs.writeFile(path.join(packageRoot, 'kb.plugin.json'), JSON.stringify({
      schema: 'kb.plugin/3',
      id: canonicalIdentity,
      version,
      cli: { commands: [{ id: 'hello', describe: 'test', handler: './dist/hello.js' }] },
    }));
    await fs.writeFile(path.join(packageRoot, 'dist/manifest.js'), `export const manifest = ${JSON.stringify({
      schema: 'kb.plugin/3',
      id: canonicalIdentity,
      version,
      cli: { commands: [{ id: 'hello', describe: 'test', handler: './dist/hello.js' }] },
    })};`);

    const integrity = `sha256-${createHash('sha256').update('plugin bytes').digest('base64')}`;
    const signatureSubject = `author/${packageName}`;
    const resolved: ResolvedPackage = {
      id: packageName,
      canonicalIdentity,
      version,
      integrity,
      primaryKind: 'plugin',
      source: 'marketplace',
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: sign(null, Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })), keys.privateKey).toString('base64'),
        signer: 'test',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: [],
      },
    };
    const source: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: publicKey,
      resolveIdentity: vi.fn(async () => ({ status: 'found' as const, package: resolved })),
      resolve: vi.fn(async () => resolved),
      install: vi.fn(async (): Promise<InstalledPackage> => ({
        id: packageName, version, packageRoot, integrity,
        artifactSha256: createHash('sha256').update('plugin bytes').digest('hex'),
      })),
      remove: vi.fn(async () => undefined),
      commitInstall: vi.fn(async () => undefined),
      rollbackInstall: vi.fn(async () => undefined),
    };
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [source],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    const result = await service.install({ scope: 'platform' }, [canonicalIdentity]);
    expect(result.installed).toEqual([expect.objectContaining({ id: canonicalIdentity, version, source: 'registry' })]);
  });

  // case: S-338.8
  it('restores a previously installed artifact and lock when manifest identity differs from Registry identity', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-canonical-adapter-mismatch-'));
    const packageName = '@vendor/adapter-artifact';
    const canonicalIdentity = '@kb-labs/adapters-cache';
    const packageRoot = path.join(root, 'node_modules', packageName);
    const originalPackageJson = JSON.stringify({ name: packageName, version: '1.0.0', type: 'module', kb: { adapter: { manifest: './dist/manifest.js' } } });
    const originalManifest = `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: canonicalIdentity,
      name: 'Cache adapter', version: '1.0.0', type: 'core', implements: 'ITestAdapter', networkRequired: false,
    })};`;
    await fs.mkdir(path.join(packageRoot, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), originalPackageJson);
    await fs.writeFile(path.join(packageRoot, 'dist/manifest.js'), originalManifest);
    // Prime the exact module URL before the package manager replaces this artifact.
    await expect(loadAdapterManifest({ packageRoot })).resolves.toMatchObject({
      kind: 'adapter', manifest: { id: canonicalIdentity },
    });
    const priorEntry = createMarketplaceEntry({
      source: 'marketplace', version: '1.0.0', integrity: 'sha256-prior', primaryKind: 'adapter',
      provides: ['adapter'], package: packageName, resolvedPath: path.join('node_modules', packageName),
      artifactSha256: 'a'.repeat(64),
      marketplaceSource: 'registry', signatureStatus: 'verified', trust: 'trusted',
    });
    await addToMarketplaceLock(root, canonicalIdentity, priorEntry);
    const priorLock = await readMarketplaceLock(root, new DiagnosticCollector());

    const version = '1.2.0';
    const integrity = `sha256-${createHash('sha256').update('new artifact').digest('base64')}`;
    const signatureSubject = `adapter-author/${packageName}`;
    const resolved: ResolvedPackage = {
      id: packageName, canonicalIdentity, version, integrity, primaryKind: 'adapter', source: 'marketplace',
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: sign(null, Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })), keys.privateKey).toString('base64'),
        signer: 'test', signedAt: new Date(0).toISOString(), verifiedChecks: [],
      },
    };
    const rollbackInstall = vi.fn(async () => {
      await fs.writeFile(path.join(packageRoot, 'package.json'), originalPackageJson);
      await fs.writeFile(path.join(packageRoot, 'dist/manifest.js'), originalManifest);
    });
    const source: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: publicKey,
      resolveIdentity: async () => ({ status: 'found', package: resolved }),
      resolve: async () => resolved,
      install: vi.fn(async () => {
        await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
          name: packageName, version, type: 'module', kb: { adapter: { manifest: './dist/manifest.js' } },
        }));
        await fs.writeFile(path.join(packageRoot, 'dist/manifest.js'), `export const manifest = ${JSON.stringify({
          schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: '@kb-labs/wrong-adapter',
          name: 'Wrong adapter', version, type: 'core', implements: 'ITestAdapter', networkRequired: false,
        })};`);
        return { id: packageName, version, packageRoot, integrity };
      }),
      remove: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall,
    };
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [source],
      registryCatalog: {
        registryUrl: 'https://registry.example.test',
        listPackages: async () => [],
        getPackage: async () => null,
      },
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    await expect(service.installAdapter(`${canonicalIdentity}@${version}`))
      .rejects.toMatchObject({ code: 'MARKETPLACE_NOT_AN_ENTITY' });

    expect(rollbackInstall).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')).toBe(originalPackageJson);
    expect(await fs.readFile(path.join(packageRoot, 'dist/manifest.js'), 'utf8')).toBe(originalManifest);
    expect(await readMarketplaceLock(root, new DiagnosticCollector())).toEqual(priorLock);
  });

  // case: S-342.13
  it('returns unconfigured status and empty catalog when only an npm source is configured', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marketplace-npm-only-service-'));
    const npmSource: MarketplaceSource = {
      kind: 'npm',
      resolveIdentity: async () => ({ status: 'not-found-unowned' }),
      resolve: async () => { throw new Error('unused'); },
      install: async () => { throw new Error('unused'); },
      remove: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
    };
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [npmSource],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    expect(service.registryCatalogStatus()).toEqual({ configured: false, trustedInstallAvailable: false });
    await expect(service.listRegistryCatalogPackages()).resolves.toEqual({ packages: [], configured: false });
    await expect(service.installAdapter('@kb-labs/adapters-cache@1.0.0'))
      .rejects.toMatchObject({ envelope: { code: 'KB_CONFIG_INVALID' } });
  });
});
