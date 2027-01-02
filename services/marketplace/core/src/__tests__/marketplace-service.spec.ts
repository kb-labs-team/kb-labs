/**
 * Tests for MarketplaceService — the unified install/uninstall/link/sync/doctor API.
 *
 * Strategy: mock PackageSource + real filesystem (tmpDir).
 * We don't mock core-discovery — we use real lock files and kb.plugin.json.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolveRoots } from '@kb-labs/core-workspace';
import { createProjectRegistry } from '@kb-labs/core-project-registry';
import type { PackageSource, MarketplaceSource, InstalledPackage, ResolvedPackage, MarketplaceEntryWithId } from '@kb-labs/marketplace-contracts';
import type { IExtensionStore, InstallPackageRequest, ResolvedStoreEntry } from '@kb-labs/core-extension-store';
import { IntegrityMismatchError } from '@kb-labs/core-extension-store';
import { readMarketplaceLock, DiagnosticCollector, createMarketplaceEntry, computePackageIntegrity, DiscoveryManager } from '@kb-labs/core-discovery';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createErrorEnvelope, toErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { MarketplaceService, MarketplaceVersionError, mergeScopedEntries, type MarketplaceServiceOptions } from '../marketplace-service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const marketplaceServiceTestKeys = crypto.generateKeyPairSync('ed25519');
const marketplaceServiceTestPublicKey = marketplaceServiceTestKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
type TestServiceOptions = Omit<MarketplaceServiceOptions, 'logger' | 'sources' | 'resolveSelectedAdapterSlot'> & {
  sources?: MarketplaceSource[];
  source?: PackageSource;
  registrySource?: PackageSource;
  resolveSelectedAdapterSlot?: MarketplaceServiceOptions['resolveSelectedAdapterSlot'];
};

function asMarketplaceSource(source: PackageSource, kind: MarketplaceSource['kind']): MarketplaceSource {
  const { withShareToken, ...base } = source;
  return {
    ...base,
    kind,
    ...(kind === 'registry' ? {
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: marketplaceServiceTestPublicKey,
    } : {}),
    async resolveIdentity(identity) {
      const resolved = await source.resolve(identity);
      if (kind !== 'registry') { return { status: 'found', package: resolved }; }
      const signatureSubject = `marketplace-service-test/${resolved.id}`;
      const payload = Buffer.from(JSON.stringify({ integrity: resolved.integrity, pkg: `${signatureSubject}@${resolved.version}` }));
      const signature = crypto.sign(null, payload, marketplaceServiceTestKeys.privateKey).toString('base64');
      return { status: 'found', package: {
        ...resolved,
        signature: { algorithm: 'ed25519', value: signature, signer: 'test', signedAt: new Date(0).toISOString(), verifiedChecks: [] },
        signatureSubject,
      } };
    },
    ...(withShareToken ? { withShareToken: (token: string) => asMarketplaceSource(withShareToken(token), kind) } : {}),
  };
}

function makeMarketplaceService(options: TestServiceOptions): MarketplaceService {
  const sources = options.sources ?? [
    ...(options.registrySource ? [asMarketplaceSource(options.registrySource, 'registry')] : []),
    ...(options.source ? [asMarketplaceSource(options.source, 'npm')] : []),
  ];
  return new MarketplaceService({ platformRoot: options.platformRoot, projectRoot: options.projectRoot, extensionStore: options.extensionStore, strategies: options.strategies, sources, logger: new NoOpLogger(), resolveSelectedAdapterSlot: options.resolveSelectedAdapterSlot ?? (async () => null) });
}

function computeIntegrity(content: string): string {
  return `sha256-${crypto.createHash('sha256').update(Buffer.from(content)).digest('base64')}`;
}

async function createPluginDir(
  tmpDir: string,
  name: string,
  id: string,
  version = '1.0.0',
): Promise<{ dir: string; integrity: string }> {
  const dir = path.join(tmpDir, 'packages', name);
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dir, 'dist', 'h.js'), 'export default async () => 0;');

  const pkgJson = JSON.stringify({ name: id, version });
  await fs.writeFile(path.join(dir, 'package.json'), pkgJson);
  await fs.writeFile(
    path.join(dir, 'kb.plugin.json'),
    JSON.stringify({
      schema: 'kb.plugin/3',
      id,
      version,
      cli: { commands: [{ id: 'hello', path: 'hello', describe: 'hi', handler: './h.js' }] },
    }),
  );

  return { dir, integrity: await computePackageIntegrity(dir) };
}

async function createAdapterDir(tmpDir: string, name: string, id: string, manifestId: string = id): Promise<string> {
  const dir = path.join(tmpDir, 'packages', name);
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    version: '1.0.0',
    kb: { adapter: { manifest: './dist/adapter-manifest.js' } },
  }));
  await fs.writeFile(path.join(dir, 'dist', 'adapter-manifest.js'), `export const manifest = ${JSON.stringify({
    schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: manifestId, name: id, version: '1.0.0', type: 'core', implements: 'ITestAdapter', networkRequired: false,
  })};`);
  return dir;
}

/**
 * Create a package directory that is NOT a KB Labs entity — just a plain
 * npm package with package.json and no kb.plugin.json / manifest.
 * Mirrors what happens when `install mind` fetches the unrelated npm `mind`
 * library instead of @kb-labs/mind (B-021).
 */
async function createNonKbPackageDir(
  tmpDir: string,
  name: string,
  id: string,
  version = '0.0.2',
): Promise<{ dir: string; integrity: string }> {
  const dir = path.join(tmpDir, 'packages', name);
  await fs.mkdir(dir, { recursive: true });
  const pkgJson = JSON.stringify({ name: id, version });
  await fs.writeFile(path.join(dir, 'package.json'), pkgJson);
  // Intentionally NO kb.plugin.json / manifest.
  return { dir, integrity: await computePackageIntegrity(dir) };
}

function createMockSource(pluginDirs: Map<string, { dir: string; version: string; integrity: string }>): PackageSource {
  return {
    async resolve(spec: string): Promise<ResolvedPackage> {
      const info = pluginDirs.get(spec);
      if (!info) { throw new Error(`Package not found: ${spec}`); }
      return {
        id: spec,
        version: info.version,
        integrity: info.integrity,
        source: 'marketplace',
        primaryKind: 'plugin',
      };
    },
    async install(pkg: ResolvedPackage, _root: string): Promise<InstalledPackage> {
      const info = pluginDirs.get(pkg.id);
      if (!info) { throw new Error(`Package not found: ${pkg.id}`); }
      return {
        id: pkg.id,
        version: pkg.version,
        packageRoot: info.dir,
        integrity: pkg.integrity,
        artifactSha256: crypto.createHash('sha256').update(`${pkg.id}@${pkg.version}`).digest('hex'),
      };
    },
    async remove(_packageId: string, _root: string): Promise<void> {
      // noop in tests
    },
    async commitInstall() {},
    async rollbackInstall() {},
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MarketplaceService', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-svc-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });


  // case: S-287.1
  it('syncs a pnpm project through the installed root resolver and ignores unbuilt project adapters', async () => {
    const platformRoot = path.join(tmpDir, 'platform');
    const projectRoot = path.join(tmpDir, 'project');
    const bin = path.join(platformRoot, 'node_modules/@kb-labs/cli-bin/dist/bin.js');
    await fs.mkdir(path.dirname(bin), { recursive: true });
    await fs.writeFile(bin, '');
    await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, 'pnpm-workspace.yaml'), 'packages: []\n');
    await fs.writeFile(path.join(projectRoot, '.kb/kb.config.json'), JSON.stringify({ platform: { mode: 'development' } }));
    const adapter = path.join(projectRoot, 'adapters/unbuilt');
    await fs.mkdir(adapter, { recursive: true });
    await fs.writeFile(path.join(adapter, 'package.json'), JSON.stringify({ name: 'unbuilt-adapter', kb: { adapter: { manifest: './dist/adapter-manifest.js' } } }));
    const home = path.join(tmpDir, 'home');
    await createProjectRegistry({ root: home }).add(projectRoot);
    const roots = await resolveRoots({ moduleUrl: pathToFileURL(bin).href, startDir: projectRoot, env: { KB_HOME: home } });
    const service = makeMarketplaceService({ platformRoot: roots.platformRoot, projectRoot: roots.projectRoot, source: createMockSource(new Map()) });
    await service.sync({ scope: 'project', projectRoot }, { include: ['adapters/*'] });
    expect(roots.platformRoot).toBe(platformRoot);
    expect(roots.sources.platform).toBe('module');
    expect(roots.sources.project).toBe('registry');
    expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toMatchObject({ plugins: {} });
  });

  // case: S-287.2
  it('surfaces a rejected project lock for doctor, uninstall, update, list and sync', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, '.kb/marketplace.lock'), '{invalid');
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source: createMockSource(new Map()) });
    const ctx = { scope: 'project' as const, projectRoot };
    for (const operation of [() => service.doctor(ctx), () => service.uninstall(ctx, ['missing']), () => service.update(ctx), () => service.list(ctx), () => service.sync(ctx, { include: [] })]) {
      await expect(operation()).rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_LOCK_INVALID' } });
    }
  });

  // case: S-332.1
  it('fails closed on an invalid project lock for every lock-reading command', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, '{invalid');
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot });
    const ctx = { scope: 'project' as const, projectRoot };

    const operations = [
      () => service.doctor(ctx),
      () => service.uninstall(ctx, ['missing']),
      () => service.update(ctx),
      () => service.list(ctx),
      () => service.sync(ctx, { include: [] }),
    ];
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ envelope: {
        code: 'KB_MARKETPLACE_LOCK_INVALID',
        details: { path: lockPath, reason: expect.any(String) },
        hint: 'Repair the file and run `kb marketplace sync --scope project`.',
      } });
      expect(await fs.readFile(lockPath, 'utf8')).toBe('{invalid');
    }
  });

  // case: S-332.2
  it('fails closed on an invalid platform lock for every lock-reading command', async () => {
    const lockPath = path.join(tmpDir, '.kb', 'marketplace.lock');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, '{invalid');
    const service = makeMarketplaceService({ platformRoot: tmpDir });
    const ctx = { scope: 'platform' as const };

    const operations = [
      () => service.doctor(ctx),
      () => service.uninstall(ctx, ['missing']),
      () => service.update(ctx),
      () => service.list(ctx),
      () => service.sync(ctx, { include: [] }),
    ];
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ envelope: {
        code: 'KB_MARKETPLACE_LOCK_INVALID',
        details: { path: lockPath, reason: expect.any(String) },
        hint: 'Repair the file and run `kb marketplace sync --scope platform`.',
      } });
      expect(await fs.readFile(lockPath, 'utf8')).toBe('{invalid');

    }
  });

  it('preserves the legacy archive digest recovery hint through lock-reading commands', async () => {
    const lockPath = path.join(tmpDir, '.kb', 'marketplace.lock');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        '@kb-labs/commit': {
          version: '1.0.0', integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
          package: '@kb-labs/commit', enabled: true, source: 'marketplace', marketplaceSource: 'npm',
          marketplaceSourceUrl: 'https://registry.npmjs.org', signatureStatus: 'unsigned',
        },
      },
    }));
    const service = makeMarketplaceService({ platformRoot: tmpDir });
    await expect(service.list({ scope: 'platform' })).rejects.toMatchObject({ envelope: {
      code: 'KB_MARKETPLACE_LOCK_INVALID',
      hint: expect.stringContaining('fresh platform or project root'),
    } });
    expect(await fs.readFile(lockPath, 'utf8')).toContain('"@kb-labs/commit"');
  });

  // ── install ──────────────────────────────────────────────────────────

  describe('install', () => {
    // case: S-268.24
    it('rejects the unsupported kb: Registry CLI prefix before contacting sources', async () => {
      const registryResolve = vi.fn(async () => ({ status: 'not-found-unowned' as const }));
      const npmResolve = vi.fn(async () => ({ status: 'not-found-unowned' as const }));
      const createSource = (kind: 'registry' | 'npm', resolveIdentity: MarketplaceSource['resolveIdentity']): MarketplaceSource => ({
        kind,
        resolveIdentity,
        async resolve() { throw new Error('identity resolver should reject the spec first'); },
        async install() { throw new Error('identity resolver should reject the spec first'); },
        async remove() {},
        async commitInstall() {},
        async rollbackInstall() {},
      });
      const service = makeMarketplaceService({
        platformRoot: tmpDir,
        sources: [createSource('registry', registryResolve), createSource('npm', npmResolve)],
      });

      await expect(service.install({ scope: 'platform' }, ['kb:no-slash-here']))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_RUNTIME_INPUT_INVALID',
          details: { field: 'specs' },
          message: expect.stringContaining('kb:'),
          hint: expect.stringContaining('@scope/name'),
        } });
      expect(registryResolve).not.toHaveBeenCalled();
      expect(npmResolve).not.toHaveBeenCalled();
      expect(await fs.readdir(tmpDir)).toEqual([]);
    });

    // case: S-268.14
    it('installs the npm artifact under the same identity recorded in the Marketplace lock', async () => {
      const { dir: sourceDir } = await createPluginDir(tmpDir, 'commit-artifact', '@kb-labs/commit');
      const packageJson = JSON.parse(await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8')) as { name: string; version: string };
      const dir = path.join(tmpDir, 'node_modules', '@kb-labs', 'commit');
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await fs.symlink(sourceDir, dir, 'dir');
      const integrity = computeIntegrity(JSON.stringify(packageJson));
      const source = createMockSource(new Map([
        ['@kb-labs/commit', { dir, version: packageJson.version, integrity }],
      ]));
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      const result = await service.install({ scope: 'platform' }, ['@kb-labs/commit']);

      expect(result.installed).toMatchObject([{ id: '@kb-labs/commit', source: 'npm' }]);
      expect(packageJson.name).toBe('@kb-labs/commit');
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.plugins['@kb-labs/commit']).toMatchObject({
        package: '@kb-labs/commit',
        marketplaceSource: 'npm',
      });
      const status = await service.list({ scope: 'platform' });
      expect(status).toMatchObject([{ id: '@kb-labs/commit', package: '@kb-labs/commit' }]);
    });

    // case: S-268.14
    it('rejects a package whose manifest identity differs from the requested Marketplace identity', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'commit', '@kb-labs/commit');
      await fs.writeFile(path.join(dir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@kb-labs/other',
        version: '1.0.0',
        cli: { commands: [{ id: 'hello', path: 'hello', describe: 'hi', handler: './h.js' }] },
      }));
      const source = createMockSource(new Map([
        ['@kb-labs/commit', { dir, version: '1.0.0', integrity }],
      ]));
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const { InvalidEntityError } = await import('../marketplace-service.js');

      await expect(service.install({ scope: 'platform' }, ['@kb-labs/commit']))
        .rejects.toBeInstanceOf(InvalidEntityError);
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.plugins['@kb-labs/commit']).toBeUndefined();
    });

    it('preserves plugin-not-found and records each source result when no source resolves the install spec', async () => {
      const registry: MarketplaceSource = {
        kind: 'registry',
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm: MarketplaceSource = {
        kind: 'npm',
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [registry, npm] });

      await expect(service.install({ scope: 'platform' }, ['@kb-labs/commit']))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_PLUGIN_NOT_FOUND',
          cause: 'registry: not-found-unowned; npm: not-found-unowned',
          details: { plugin: '@kb-labs/commit' },
        } });
    });

    it('does not resolve a Registry-owned identity from npm', async () => {
      const projectRoot = path.join(tmpDir, 'owned-identity-project');
      await fs.mkdir(projectRoot, { recursive: true });
      const npmResolve = vi.fn(async (_identity: string) => ({ status: 'not-found-unowned' as const }));
      const registry: MarketplaceSource = {
        kind: 'registry',
        async resolveIdentity() { return { status: 'not-found-owned' }; },
        async resolve() { throw new Error('owned Registry identity has no package'); },
        async install() { throw new Error('owned Registry identity must not install'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm: MarketplaceSource = {
        kind: 'npm',
        async resolveIdentity(identity) { npmResolve(identity); return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('npm fallback must not resolve an owned identity'); },
        async install() { throw new Error('npm fallback must not install an owned identity'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [registry, npm] });

      await expect(service.install({ scope: 'project', projectRoot }, ['@kb-labs/reserved-plugin']))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_IDENTITY_RESERVED' } });
      expect(npmResolve).not.toHaveBeenCalled();
    });

    it('resolves canonical plugin identities through the Registry before npm', async () => {
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(projectRoot, { recursive: true });
      const { dir, integrity } = await createPluginDir(projectRoot, 'commit-plugin', '@kb-labs/commit');
      const npmSource: PackageSource = {
        async resolve() { throw new Error('npm must not resolve a Registry identity'); },
        async install() { throw new Error('npm must not install a Registry identity'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const registrySource: PackageSource = {
        async resolve(spec) {
          if (spec !== '@kb-labs/commit@^1.0.0') { throw new Error(`unexpected Marketplace install spec ${spec}`); }
          return { id: '@kb-labs/commit', version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'plugin', signature: { algorithm: 'ed25519', value: 'test', signer: 'test', signedAt: new Date(0).toISOString(), verifiedChecks: ['integrity'] } };
        },
        async install(pkg) { return { id: pkg.id, version: pkg.version, packageRoot: dir, integrity, artifactSha256: crypto.createHash('sha256').update(`${pkg.id}@${pkg.version}`).digest('hex') }; },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source: npmSource, registrySource });

      await expect(service.install({ scope: 'project', projectRoot }, ['@kb-labs/commit@^1.0.0']))
        .resolves.toMatchObject({ installed: [{ spec: '@kb-labs/commit@^1.0.0', id: '@kb-labs/commit', source: 'registry', signatureStatus: 'verified' }] });
      const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      expect(lock?.plugins['@kb-labs/commit']).toMatchObject({ marketplaceSource: 'registry', signatureStatus: 'verified' });
    });

    it('persists treeIntegrity for Registry installs whose tarball sha256 differs from directory-tree hash', async () => {
      const { dir } = await createPluginDir(tmpDir, 'commit-registry-tree', '@kb-labs/commit');
      const expectedTreeIntegrity = await computePackageIntegrity(dir);
      const tarballBytes = Buffer.from('registry-tarball-bytes-for-commit');
      const tarballSha256Hex = crypto.createHash('sha256').update(tarballBytes).digest('hex');
      const tarballIntegrity = `sha256-${crypto.createHash('sha256').update(tarballBytes).digest('base64')}`;
      expect(tarballIntegrity).not.toBe(expectedTreeIntegrity);

      const registrySource: PackageSource = {
        async resolve() {
          return { id: '@kb-labs/commit', version: '2.123.0', integrity: tarballIntegrity, source: 'marketplace', primaryKind: 'plugin' };
        },
        async install(pkg) {
          return { id: pkg.id, version: pkg.version, packageRoot: dir, integrity: tarballIntegrity, artifactSha256: tarballSha256Hex };
        },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, registrySource });

      await service.install({ scope: 'platform' }, ['@kb-labs/commit']);
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lock?.plugins['@kb-labs/commit']).toMatchObject({
        integrity: tarballIntegrity,
        treeIntegrity: expectedTreeIntegrity,
        artifactSha256: tarballSha256Hex,
        marketplaceSource: 'registry',
        signatureStatus: 'verified',
      });

      const dm = new DiscoveryManager({ root: tmpDir, verifyIntegrity: true });
      const discovered = await dm.discover();
      expect(discovered.plugins).toHaveLength(1);
      expect(discovered.plugins[0]!.id).toBe('@kb-labs/commit');
      expect(discovered.diagnostics.filter(d => d.code === 'INTEGRITY_MISMATCH')).toHaveLength(0);
    });

    // case: S-268.27
    it('fails closed instead of falling back to npm for a plugin missing from the configured Registry', async () => {
      const projectRoot = path.join(tmpDir, 'plugin-no-npm-fallback-project');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const { dir, integrity } = await createPluginDir(projectRoot, 'npm-only-plugin', '@kb-labs/npm-only-plugin');
      const npmBase = createMockSource(new Map([['@kb-labs/npm-only-plugin', { dir, version: '1.0.0', integrity }]]));
      const npmInstall = vi.spyOn(npmBase, 'install');
      const registry: MarketplaceSource = {
        kind: 'registry',
        registrySourceUrl: 'https://registry.example.test',
        verificationKey: marketplaceServiceTestPublicKey,
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm = asMarketplaceSource(npmBase, 'npm');
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [registry, npm] });

      await expect(service.install({ scope: 'project', projectRoot }, ['@kb-labs/npm-only-plugin']))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_RESOLUTION_FAILED',
          details: { package: '@kb-labs/npm-only-plugin', scope: 'project' },
          message: expect.stringContaining('Registry'),
        } });
      expect(npmInstall).not.toHaveBeenCalled();
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toBeNull();
    });

    // case: S-268.27
    it('rejects a plugin update from npm when a Registry source is configured without querying npm', async () => {
      const packageId = '@kb-labs/npm-installed-plugin';
      const projectRoot = path.join(tmpDir, 'plugin-update-no-npm-fallback-project');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const { dir, integrity } = await createPluginDir(projectRoot, 'npm-installed-plugin', packageId, '1.0.0');
      const info = { dir, version: '1.0.0', integrity };
      const npmBase = createMockSource(new Map([[packageId, info]]));
      const npmOnlyService = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source: npmBase });
      await npmOnlyService.install({ scope: 'project', projectRoot }, [packageId]);
      const lockBefore = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      info.version = '2.0.0';

      const npmResolve = vi.fn(async () => ({
        status: 'found' as const,
        package: { id: packageId, version: '2.0.0', integrity, source: 'marketplace' as const, primaryKind: 'plugin' as const },
      }));
      const npmInstall = vi.spyOn(npmBase, 'install');
      const registry: MarketplaceSource = {
        kind: 'registry',
        registrySourceUrl: 'https://registry.example.test',
        verificationKey: marketplaceServiceTestPublicKey,
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm: MarketplaceSource = {
        ...asMarketplaceSource(npmBase, 'npm'),
        resolveIdentity: npmResolve,
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [registry, npm] });

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_RESOLUTION_FAILED',
          details: { package: packageId, scope: 'project' },
          message: expect.stringContaining('Registry'),
        } });
      expect(npmResolve).not.toHaveBeenCalled();
      expect(npmInstall).not.toHaveBeenCalled();
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toEqual(lockBefore);
    });

    // case: S-268.27
    it('routes plugin installs to Registry even when Registry is not at index 0 in sources', async () => {
      const projectRoot = path.join(tmpDir, 'registry-second-project');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const { dir, integrity } = await createPluginDir(projectRoot, 'registry-second-plugin', '@kb-labs/registry-second');
      const npmResolve = vi.fn(async () => ({ status: 'not-found-unowned' as const }));
      const npm: MarketplaceSource = {
        kind: 'npm',
        async resolveIdentity() { return npmResolve(); },
        async resolve() { throw new Error('npm must not resolve plugin ahead of Registry'); },
        async install() { throw new Error('npm must not install plugin ahead of Registry'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const registry = asMarketplaceSource(
        createMockSource(new Map([['@kb-labs/registry-second', { dir, version: '1.0.0', integrity }]])),
        'registry',
      );
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [npm, registry] });

      await expect(service.install({ scope: 'project', projectRoot }, ['@kb-labs/registry-second']))
        .resolves.toMatchObject({ installed: [{ id: '@kb-labs/registry-second', source: 'registry', signatureStatus: 'verified' }] });
      expect(npmResolve).not.toHaveBeenCalled();
    });

    // case: S-268.27
    it('allows adapter installation from npm when a Registry source is also configured', async () => {
      const packageId = '@kb-labs/npm-adapter';
      const adapterDir = await createAdapterDir(tmpDir, 'npm-adapter', packageId);
      const integrity = computeIntegrity(await fs.readFile(path.join(adapterDir, 'package.json'), 'utf8'));
      const registry: MarketplaceSource = {
        kind: 'registry',
        registrySourceUrl: 'https://registry.example.test',
        verificationKey: marketplaceServiceTestPublicKey,
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm: MarketplaceSource = {
        kind: 'npm',
        async resolveIdentity() {
          return {
            status: 'found',
            package: { id: packageId, version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'adapter' },
          };
        },
        async resolve() { throw new Error('identity resolver used'); },
        async install(pkg) {
          return {
            id: pkg.id,
            version: pkg.version,
            packageRoot: adapterDir,
            integrity,
            artifactSha256: crypto.createHash('sha256').update(`${pkg.id}@${pkg.version}`).digest('hex'),
          };
        },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [registry, npm] });

      await expect(service.install({ scope: 'platform' }, [packageId]))
        .resolves.toMatchObject({ installed: [{ id: packageId, primaryKind: 'adapter', source: 'npm', signatureStatus: 'unsigned' }] });
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lock?.adapters?.[packageId]).toMatchObject({ marketplaceSource: 'npm', signatureStatus: 'unsigned' });
    });

    // case: S-268.27
    it('rolls back and rejects an npm package that claims adapter metadata but installs as a plugin when Registry is configured', async () => {
      const packageId = '@kb-labs/disguised-plugin';
      const { dir, integrity } = await createPluginDir(tmpDir, 'disguised-plugin', packageId);
      const rollbackInstall = vi.fn(async () => {});
      const registry: MarketplaceSource = {
        kind: 'registry',
        registrySourceUrl: 'https://registry.example.test',
        verificationKey: marketplaceServiceTestPublicKey,
        async resolveIdentity() { return { status: 'not-found-unowned' }; },
        async resolve() { throw new Error('unreachable'); },
        async install() { throw new Error('unreachable'); },
        async remove() {}, async commitInstall() {}, async rollbackInstall() {},
      };
      const npm: MarketplaceSource = {
        kind: 'npm',
        async resolveIdentity() {
          return {
            status: 'found',
            package: { id: packageId, version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'adapter' },
          };
        },
        async resolve() { throw new Error('identity resolver used'); },
        async install(pkg) {
          return {
            id: pkg.id,
            version: pkg.version,
            packageRoot: dir,
            integrity,
            artifactSha256: crypto.createHash('sha256').update(`${pkg.id}@${pkg.version}`).digest('hex'),
          };
        },
        async remove() {}, async commitInstall() {}, rollbackInstall,
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [registry, npm] });

      await expect(service.install({ scope: 'platform' }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_RESOLUTION_FAILED',
          details: { package: packageId, scope: 'platform' },
        } });
      expect(rollbackInstall).toHaveBeenCalledWith(packageId, tmpDir);
      expect(await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform')).toBeNull();
    });

    it('rejects packages without source metadata before installing', async () => {
      const install = vi.fn(async (): Promise<InstalledPackage> => {
        throw new Error('must not install an unclassified package');
      });
      const source: PackageSource = {
        async resolve(): Promise<ResolvedPackage> {
          return { id: '@kb-labs/unknown', version: '1.0.0', integrity: '', source: 'marketplace' };
        },
        install,
        async remove() {},
        async commitInstall() {},
        async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const { PackageClassificationError } = await import('../marketplace-service.js');

      await expect(service.install({ scope: 'platform' }, ['@kb-labs/unknown']))
        .rejects.toBeInstanceOf(PackageClassificationError);
      expect(install).not.toHaveBeenCalled();
    });

    it('installs project pins into the shared store and changes only marketplace.lock', async () => {
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const { dir, integrity } = await createPluginDir(tmpDir, 'store-plugin', '@kb-labs/store-plugin');
      const source = createMockSource(new Map([
        ['@kb-labs/store-plugin', { dir, version: '1.0.0', integrity }],
      ]));
      const resolved = await source.resolve('@kb-labs/store-plugin');
      const storeEntry = {
        schema: 'kb.store-entry/1' as const,
        name: resolved.id,
        version: resolved.version,
        kind: 'plugin' as const,
        integrity,
        artifactSha256: crypto.createHash('sha256').update(`${resolved.id}@${resolved.version}`).digest('hex'),
        installedAt: new Date().toISOString(),
      };
      const stored: ResolvedStoreEntry = { entry: storeEntry, packageRoot: dir, entryDir: tmpDir };
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        async resolve() { return stored; },
        async listEntries() { return [storeEntry]; },
      };
      const sourceInstall = vi.spyOn(source, 'install');
      const sourceRemove = vi.spyOn(source, 'remove');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source, extensionStore: store });

      await service.install({ scope: 'project', projectRoot }, ['@kb-labs/store-plugin']);
      await service.uninstall({ scope: 'project', projectRoot }, ['@kb-labs/store-plugin']);

      expect(sourceInstall).not.toHaveBeenCalled();
      expect(sourceRemove).not.toHaveBeenCalled();
      expect(await fs.readdir(projectRoot)).toEqual(['.kb']);
      expect(await fs.readdir(path.join(projectRoot, '.kb'))).toEqual(['kb.config.json', 'marketplace.lock']);
    });

    // case: S-268.4
    it('renders extension-store integrity failures as Marketplace integrity errors for Registry installs', async () => {
      const projectRoot = path.join(tmpDir, 'registry-integrity-project');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const packageId = '@kb-labs/registry-integrity';
      const { dir, integrity } = await createPluginDir(tmpDir, 'registry-integrity', packageId);
      const source = createMockSource(new Map([
        [packageId, { dir, version: '1.0.1', integrity }],
      ]));
      const actual = computeIntegrity('tampered Registry tarball');
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        async resolve() {
          throw new IntegrityMismatchError({ plugin: packageId, expected: integrity, actual });
        },
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({
        platformRoot: tmpDir, projectRoot, registrySource: source, extensionStore: store,
      });

      await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH', details: { package: packageId, scope: 'project' },
          hint: expect.stringMatching(/\S/),
        } });
      await expect(fs.access(path.join(projectRoot, '.kb', 'marketplace.lock')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    });

    // case: S-225.2
    it('purges and replaces an orphaned mismatched store entry unreferenced by any active lock', async () => {
      const kbHome = path.join(tmpDir, 'home');
      const platformRoot = path.join(tmpDir, 'platform');
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      await createProjectRegistry({ root: kbHome }).add(projectRoot);

      const packageId = '@kb-labs/orphan-plugin';
      const version = '1.0.0';
      const { dir, integrity: freshIntegrity } = await createPluginDir(tmpDir, 'orphan-plugin', packageId, version);
      const staleIntegrity = computeIntegrity('stale-orphaned-tarball');
      const storeRoot = path.join(kbHome, 'store');
      const entriesDir = path.join(storeRoot, 'entries');
      const entryDir = path.join(entriesDir, '@kb-labs+orphan-plugin@1.0.0');
      await fs.mkdir(entryDir, { recursive: true });
      await fs.writeFile(path.join(entryDir, 'entry.json'), JSON.stringify({
        schema: 'kb.store-entry/1',
        name: packageId,
        version,
        kind: 'plugin',
        integrity: staleIntegrity,
        installedAt: new Date(0).toISOString(),
      }));

      // Simulate orphaned entry left behind after uninstall: both locks exist and are empty.
      await fs.writeFile(path.join(platformRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {},
      }));
      await fs.writeFile(path.join(projectRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
      }));

      const source = createMockSource(new Map([
        [packageId, { dir, version, integrity: freshIntegrity }],
      ]));
      const artifactSha256 = 'a'.repeat(64);
      let resolveCalls = 0;
      const store: IExtensionStore = {
        root: storeRoot,
        casDir: path.join(storeRoot, 'cas'),
        entriesDir,
        async lookup(ref) {
          try {
            const raw = JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8'));
            if (ref.expectedIntegrity && raw.integrity !== ref.expectedIntegrity) {
              throw new IntegrityMismatchError({ plugin: ref.name, expected: ref.expectedIntegrity, actual: raw.integrity });
            }
            return { entry: raw, entryDir, packageRoot: dir };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
            throw error;
          }
        },
        async resolve(request) {
          resolveCalls += 1;
          const existing = await this.lookup(request);
          if (existing) { return existing; }
          const freshEntry = {
            schema: 'kb.store-entry/1' as const,
            name: request.name,
            version: request.version,
            kind: request.kind,
            integrity: request.expectedIntegrity ?? freshIntegrity,
            artifactSha256,
            installedAt: new Date().toISOString(),
          };
          await fs.mkdir(entryDir, { recursive: true });
          await fs.writeFile(path.join(entryDir, 'entry.json'), JSON.stringify(freshEntry));
          return { entry: freshEntry, entryDir, packageRoot: dir };
        },
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({
        platformRoot,
        registrySource: source,
        extensionStore: store,
      });

      const result = await service.install({ scope: 'platform' }, [packageId]);

      expect(resolveCalls).toBe(2);
      expect(result.installed).toHaveLength(1);
      expect(result.installed[0]).toMatchObject({ id: packageId, version });
      const lock = await readMarketplaceLock(platformRoot, new DiagnosticCollector(), 'platform');
      expect(lock?.plugins[packageId]).toMatchObject({ version, integrity: freshIntegrity });
      const storedEntry = JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8'));
      expect(storedEntry.integrity).toBe(freshIntegrity);
    });

    // case: S-225.3
    it('fails closed when a mismatched store entry is referenced by an active platform or registered project lock', async () => {
      const kbHome = path.join(tmpDir, 'home');
      const platformRoot = path.join(tmpDir, 'platform');
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      await createProjectRegistry({ root: kbHome }).add(projectRoot);

      const packageId = '@kb-labs/shared-plugin';
      const version = '1.0.0';
      const { dir, integrity: freshIntegrity } = await createPluginDir(tmpDir, 'shared-plugin', packageId, version);
      const staleIntegrity = computeIntegrity('active-pinned-tarball');
      const storeRoot = path.join(kbHome, 'store');
      const entriesDir = path.join(storeRoot, 'entries');
      const entryDir = path.join(entriesDir, '@kb-labs+shared-plugin@1.0.0');
      await fs.mkdir(entryDir, { recursive: true });
      await fs.writeFile(path.join(entryDir, 'entry.json'), JSON.stringify({
        schema: 'kb.store-entry/1',
        name: packageId,
        version,
        kind: 'plugin',
        integrity: staleIntegrity,
        installedAt: new Date(0).toISOString(),
      }));

      // Active pin lives in the registered project lock, NOT in platform lock.
      await fs.writeFile(path.join(platformRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {},
      }));
      await fs.writeFile(path.join(projectRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          [packageId]: {
            source: 'marketplace',
            package: packageId,
            version,
            integrity: staleIntegrity,
            artifactSha256: 'b'.repeat(64),
            marketplaceSource: 'registry',
            signatureStatus: 'verified',
            enabled: true,
          },
        },
      }));

      const source = createMockSource(new Map([
        [packageId, { dir, version, integrity: freshIntegrity }],
      ]));
      let resolveCalls = 0;
      const store: IExtensionStore = {
        root: storeRoot,
        casDir: path.join(storeRoot, 'cas'),
        entriesDir,
        async lookup(ref) {
          try {
            const raw = JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8'));
            if (ref.expectedIntegrity && raw.integrity !== ref.expectedIntegrity) {
              throw new IntegrityMismatchError({ plugin: ref.name, expected: ref.expectedIntegrity, actual: raw.integrity });
            }
            return { entry: raw, entryDir, packageRoot: dir };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
            throw error;
          }
        },
        async resolve(request) {
          resolveCalls += 1;
          const existing = await this.lookup(request);
          if (existing) { return existing; }
          throw new Error('Must not reinstall while referenced by an active lock');
        },
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({
        platformRoot,
        registrySource: source,
        extensionStore: store,
      });

      await expect(service.install({ scope: 'platform' }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH',
          details: { package: packageId, scope: 'platform' },
          hint: expect.stringMatching(/\S/),
        } });
      expect(resolveCalls).toBe(1);
      // Existing entry remains untouched on disk.
      expect(JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8')).integrity).toBe(staleIntegrity);

      // Corrupt project registry must also fail closed and keep the store entry intact.
      await fs.writeFile(path.join(kbHome, 'projects.json'), '{corrupt');
      resolveCalls = 0;
      await expect(service.install({ scope: 'platform' }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH',
          details: { package: packageId, scope: 'platform' },
          hint: expect.stringMatching(/\S/),
        } });
      expect(resolveCalls).toBe(1);
      expect(JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8')).integrity).toBe(staleIntegrity);

      // MarketplaceVersionError('INTEGRITY_MISMATCH') must carry a non-empty hint and never trigger KB_PLUGIN_CONTRACT_VIOLATION.
      const versionError = new MarketplaceVersionError('INTEGRITY_MISMATCH', packageId, '1.0.0', '1.0.0');
      expect(versionError.hint).toMatch(/\S/);
      const envelope = toErrorEnvelope(versionError);
      expect(envelope.code).not.toBe('KB_PLUGIN_CONTRACT_VIOLATION');
      expect(envelope.hint).toMatch(/\S/);
    });

    // case: S-225.3
    it('fails closed when a project install hits a store entry referenced by the platform lock', async () => {
      const kbHome = path.join(tmpDir, 'home');
      const platformRoot = path.join(tmpDir, 'platform');
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');

      const packageId = '@kb-labs/platform-pinned';
      const version = '1.0.0';
      const { dir, integrity: freshIntegrity } = await createPluginDir(tmpDir, 'platform-pinned', packageId, version);
      const staleIntegrity = computeIntegrity('platform-pinned-tarball');
      const storeRoot = path.join(kbHome, 'store');
      const entriesDir = path.join(storeRoot, 'entries');
      const entryDir = path.join(entriesDir, '@kb-labs+platform-pinned@1.0.0');
      await fs.mkdir(entryDir, { recursive: true });
      await fs.writeFile(path.join(entryDir, 'entry.json'), JSON.stringify({
        schema: 'kb.store-entry/1',
        name: packageId,
        version,
        kind: 'plugin',
        integrity: staleIntegrity,
        installedAt: new Date(0).toISOString(),
      }));

      await fs.writeFile(path.join(platformRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          [packageId]: {
            source: 'marketplace',
            package: packageId,
            version,
            integrity: staleIntegrity,
            artifactSha256: 'c'.repeat(64),
            marketplaceSource: 'registry',
            signatureStatus: 'verified',
            enabled: true,
          },
        },
        adapters: {},
      }));

      const source = createMockSource(new Map([
        [packageId, { dir, version, integrity: freshIntegrity }],
      ]));
      let resolveCalls = 0;
      const store: IExtensionStore = {
        root: storeRoot,
        casDir: path.join(storeRoot, 'cas'),
        entriesDir,
        async lookup(ref) {
          const raw = JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8'));
          if (ref.expectedIntegrity && raw.integrity !== ref.expectedIntegrity) {
            throw new IntegrityMismatchError({ plugin: ref.name, expected: ref.expectedIntegrity, actual: raw.integrity });
          }
          return { entry: raw, entryDir, packageRoot: dir };
        },
        async resolve(request) {
          resolveCalls += 1;
          const existing = await this.lookup(request);
          if (existing) { return existing; }
          throw new Error('Must not reinstall while referenced by platform lock');
        },
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({
        platformRoot,
        projectRoot,
        registrySource: source,
        extensionStore: store,
      });

      await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: {
          code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH',
          details: { package: packageId, scope: 'project' },
          hint: expect.stringMatching(/\S/),
        } });
      expect(resolveCalls).toBe(1);
      expect(JSON.parse(await fs.readFile(path.join(entryDir, 'entry.json'), 'utf8')).integrity).toBe(staleIntegrity);
    });

    it('installs a plugin and writes to marketplace.lock', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'test-plugin', '@kb-labs/test-plugin');
      const source = createMockSource(
        new Map([['@kb-labs/test-plugin', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const result = await service.install({ scope: "platform" }, ['@kb-labs/test-plugin']);

      expect(result.installed).toHaveLength(1);
      expect(result.installed[0]!.id).toBe('@kb-labs/test-plugin');
      expect(result.installed[0]!.version).toBe('1.0.0');
      expect(result.installed[0]!.primaryKind).toBe('plugin');
      expect(result.installed[0]!.provides).toContain('plugin');
      expect(result.installed[0]!.provides).toContain('cli-command');
      expect(result.warnings).toHaveLength(0);

      // Verify lock file
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock).not.toBeNull();
      expect(lock!.plugins['@kb-labs/test-plugin']).toBeDefined();
      expect(lock!.plugins['@kb-labs/test-plugin']!.version).toBe('1.0.0');
      expect(lock!.plugins['@kb-labs/test-plugin']!).toMatchObject({
        source: 'marketplace', marketplaceSource: 'npm', signatureStatus: 'unsigned',
      });
    });

    // case: S-220.6
    it('refuses a republished installed version whose integrity changed', async () => {
      const packageId = '@kb-labs/pinned-plugin';
      const projectRoot = path.join(tmpDir, 'project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'pinned-plugin', packageId, '1.0.0');
      const info = { dir, version: '1.0.0', integrity };
      const source = createMockSource(new Map([[packageId, info]]));
      const install = vi.spyOn(source, 'install');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const before = await readMarketplaceLock(projectRoot, new DiagnosticCollector());
      info.integrity = `${integrity}-republished`;

      await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH', installedVersion: '1.0.0' });

      expect(install).toHaveBeenCalledTimes(1);
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector())).toEqual(before);
    });

    // case: S-220.7
    it('refuses update when registry latest equals the installed version', async () => {
      await expectUpdateVersionError('1.4.0', '1.4.0');
    });

    // case: S-220.8
    it('refuses update when registry latest is lower than the installed version', async () => {
      await expectUpdateVersionError('2.0.0', '1.9.0');
    });

    // case: S-220.9
    it('updates the pin when registry latest is higher than the installed version', async () => {
      const packageId = '@kb-labs/update-plugin';
      const projectRoot = path.join(tmpDir, 'project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'update-plugin', packageId, '1.4.0');
      const info = { dir, version: '1.4.0', integrity };
      const source = createMockSource(new Map([[packageId, info]]));
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'project', projectRoot }, [packageId]);
      info.version = '1.5.0';

      const result = await service.update({ scope: 'project', projectRoot }, [packageId]);

      expect(result.installed[0]).toMatchObject({ id: packageId, version: '1.5.0' });
      expect((await readMarketplaceLock(projectRoot, new DiagnosticCollector()))?.plugins[packageId])
        .toMatchObject({ version: '1.5.0', integrity });
    });

    // case: S-339.1
    it('keeps Registry provenance when updating a Registry plugin', async () => {
      const packageId = '@kb-labs/update-plugin';
      const projectRoot = path.join(tmpDir, 'registry-update-project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'registry-update-plugin', packageId, '1.4.0');
      const info = { dir, version: '1.4.0', integrity };
      const registrySource = createMockSource(new Map([[packageId, info]]));
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, registrySource });

      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const lockAfterInstall = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      info.version = '1.5.0';
      const result = await service.update({ scope: 'project', projectRoot }, [packageId]);
      const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      const previousEntry = lockAfterInstall?.plugins[packageId];
      if (!previousEntry || previousEntry.source !== 'marketplace' || previousEntry.marketplaceSource !== 'registry') {
        throw new Error('Expected the installed Registry package to have a marketplace lock entry');
      }

      expect(result.installed[0]).toMatchObject({ id: packageId, version: '1.5.0', source: 'registry' });
      expect(lock?.plugins[packageId]).toMatchObject({
        version: '1.5.0',
        marketplaceSource: 'registry',
        marketplaceSourceUrl: 'https://registry.example.test',
        marketplaceSourceChannel: 'ordered',
        marketplaceSourceKeyFingerprint: `sha256-${crypto.createHash('sha256').update(marketplaceServiceTestPublicKey).digest('hex')}`,
      });
      expect(lock?.plugins[packageId]).toMatchObject({
        marketplaceSourceUrl: previousEntry.marketplaceSourceUrl,
        marketplaceSourceChannel: previousEntry.marketplaceSourceChannel,
        marketplaceSourceKeyFingerprint: previousEntry.marketplaceSourceKeyFingerprint,
      });
    });

    // case: S-339.2
    it.each(['Registry URL', 'signing key'])('refuses Registry updates after the configured %s changes', async changedTrust => {
      const packageId = '@kb-labs/update-trust-plugin';
      const projectRoot = path.join(tmpDir, 'registry-update-trust-project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'registry-update-trust-plugin', packageId, '1.4.0');
      const info = { dir, version: '1.4.0', integrity };
      const source = asMarketplaceSource(createMockSource(new Map([[packageId, info]])), 'registry');
      const sources = [source];
      const resolveSpy = vi.spyOn(source, 'resolveIdentity');
      const installSpy = vi.spyOn(source, 'install');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources });

      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const lockBefore = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      if (changedTrust === 'Registry URL') { source.registrySourceUrl = 'https://replacement.example.test'; }
      else { source.verificationKey = 'replacement-key'; }

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: { code: 'KB_CONFIG_INVALID' } });

      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toEqual(lockBefore);
      expect(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).toContain('"version":"1.4.0"');
    });

    // case: S-220.7
    it('returns VERSION_NOT_HIGHER for unsigned third-party Registry same-version updates and still requires provenance for official namespaces', async () => {
      const packageId = '@e2e/unsigned-registry-plugin';
      const projectRoot = path.join(tmpDir, 'unsigned-registry-update-project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'unsigned-registry-plugin', packageId, '1.0.0');
      const info = { dir, version: '1.0.0', integrity };
      const { withShareToken: _withShareToken, ...baseSource } = createMockSource(new Map([[packageId, info]]));
      const unsignedRegistry: MarketplaceSource = {
        ...baseSource,
        kind: 'registry',
        registrySourceUrl: 'https://registry.example.test',
        async resolveIdentity(identity) {
          const resolved = await baseSource.resolve(identity);
          return { status: 'found', package: resolved };
        },
      };
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [unsignedRegistry] });

      await service.install({ scope: 'project', projectRoot }, [packageId]);

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ code: 'VERSION_NOT_HIGHER', installedVersion: '1.0.0', requestedVersion: '1.0.0' });

      // A registry configured with a verificationKey for official packages still serves
      // unsigned third-party packages; same-version updates must report VERSION_NOT_HIGHER.
      const keyedBase = asMarketplaceSource(createMockSource(new Map([[packageId, info]])), 'registry');
      const keyedUnsignedThirdPartyRegistry: MarketplaceSource = {
        ...keyedBase,
        registrySourceUrl: 'https://registry.example.test',
        async resolveIdentity(identity) {
          const resolved = await baseSource.resolve(identity);
          return { status: 'found', package: resolved };
        },
      };
      const keyedService = makeMarketplaceService({ platformRoot: tmpDir, sources: [keyedUnsignedThirdPartyRegistry] });
      await expect(keyedService.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ code: 'VERSION_NOT_HIGHER', installedVersion: '1.0.0', requestedVersion: '1.0.0' });

      // A 1.0.0 -> 1.1.0 unsigned third-party update through a keyed registry must succeed
      // while preserving canonical identity, registry URL/channel, and unsigned/untrusted state.
      const { dir: dirV2, integrity: integrityV2 } = await createPluginDir(projectRoot, 'unsigned-registry-plugin-v2', packageId, '1.1.0');
      const { withShareToken: _withShareTokenV2, ...baseSourceV2 } = createMockSource(new Map([[packageId, { dir: dirV2, version: '1.1.0', integrity: integrityV2 }]]));
      const keyedUnsignedV2Registry: MarketplaceSource = {
        ...keyedBase,
        registrySourceUrl: 'https://registry.example.test',
        async resolve(identity) {
          return baseSourceV2.resolve(identity);
        },
        async resolveIdentity(identity) {
          const resolved = await baseSourceV2.resolve(identity);
          return { status: 'found', package: resolved };
        },
      };
      const keyedServiceV2 = makeMarketplaceService({ platformRoot: tmpDir, sources: [keyedUnsignedV2Registry] });
      await keyedServiceV2.update({ scope: 'project', projectRoot }, [packageId]);
      const updatedLock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      const updatedEntry = updatedLock?.plugins[packageId];
      expect(updatedEntry).toMatchObject({
        package: packageId,
        version: '1.1.0',
        integrity: integrityV2,
        source: 'marketplace',
        marketplaceSource: 'registry',
        marketplaceSourceUrl: 'https://registry.example.test',
        marketplaceSourceChannel: 'ordered',
        signatureStatus: 'unsigned',
        trust: 'untrusted',
      });
      if (updatedEntry?.source !== 'marketplace') {
        throw new Error(`Expected marketplace lock entry for ${packageId}`);
      }
      expect(updatedEntry.marketplaceSourceKeyFingerprint).toBeUndefined();

      // Official namespaces with an unsigned lock entry and no key fingerprint must still fail closed.
      const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
      const lock = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { plugins: Record<string, Record<string, unknown>> };
      const officialId = '@kb-labs/unsigned-official-plugin';
      const entry = lock.plugins[packageId]!;
      delete lock.plugins[packageId];
      lock.plugins[officialId] = { ...entry, package: officialId };
      await fs.writeFile(lockPath, JSON.stringify(lock, null, 2));
      await expect(keyedServiceV2.update({ scope: 'project', projectRoot }, [officialId]))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_PROVENANCE_REQUIRED' } });
    });

    // case: S-339.3
    it('does not fall back when the pinned Registry leaves the ordered source list', async () => {
      const packageId = '@kb-labs/update-channel-plugin';
      const projectRoot = path.join(tmpDir, 'registry-update-channel-project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'registry-update-channel-plugin', packageId, '1.4.0');
      const info = { dir, version: '1.4.0', integrity };
      const registry = asMarketplaceSource(createMockSource(new Map([[packageId, info]])), 'registry');
      const fallback = asMarketplaceSource(createMockSource(new Map([[packageId, info]])), 'npm');
      const registryResolve = vi.spyOn(registry, 'resolveIdentity');
      const fallbackResolve = vi.spyOn(fallback, 'resolveIdentity');
      const sources = [registry, fallback];
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources });

      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const lockBefore = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      sources.splice(0, 1);

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: { code: 'KB_CONFIG_INVALID' } });

      expect(registryResolve).toHaveBeenCalledTimes(1);
      expect(fallbackResolve).not.toHaveBeenCalled();
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toEqual(lockBefore);
      expect(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).toContain('"version":"1.4.0"');
    });

    // case: S-339.4
    it('refuses Registry updates that resolve to a different canonical plugin identity', async () => {
      const packageId = '@kb-labs/update-identity-plugin';
      const wrongIdentity = '@kb-labs/replacement-plugin';
      const projectRoot = path.join(tmpDir, 'registry-update-identity-project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'registry-update-identity-plugin', packageId, '1.4.0');
      const info = { dir, version: '1.4.0', integrity };
      const source = asMarketplaceSource(createMockSource(new Map([[packageId, info]])), 'registry');
      const resolveSpy = vi.spyOn(source, 'resolveIdentity');
      const installSpy = vi.spyOn(source, 'install');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [source] });

      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const lockBefore = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      const initialResolution = await source.resolveIdentity(packageId);
      if (initialResolution.status !== 'found') { throw new Error('test package failed to resolve'); }
      resolveSpy.mockResolvedValue({ status: 'found', package: {
        ...initialResolution.package,
        id: wrongIdentity,
        canonicalIdentity: wrongIdentity,
        version: '1.5.0',
      } });

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_PACKAGE_INVALID' } });

      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project')).toEqual(lockBefore);
      expect(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).toContain('"version":"1.4.0"');
    });

    it('warns for unknown requested packages and leaves existing pins unchanged', async () => {
      const packageId = '@kb-labs/pinned-plugin';
      const unknownPackageId = '@kb-labs/not-published';
      const projectRoot = path.join(tmpDir, 'project');
      const { dir, integrity } = await createPluginDir(projectRoot, 'pinned-plugin', packageId, '1.0.0');
      const source = createMockSource(new Map([[packageId, { dir, version: '1.0.0', integrity }]]));
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const before = await readMarketplaceLock(projectRoot, new DiagnosticCollector());

      const result = await service.update({ scope: 'project', projectRoot }, [unknownPackageId]);

      expect(result.warnings.some(warning => warning.includes(unknownPackageId))).toBe(true);
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector())).toEqual(before);
    });

    async function expectUpdateVersionError(installedVersion: string, requestedVersion: string): Promise<void> {
      const packageId = '@kb-labs/update-plugin';
      const projectRoot = path.join(tmpDir, `project-${requestedVersion}`);
      const { dir, integrity } = await createPluginDir(projectRoot, 'update-plugin', packageId, installedVersion);
      const info = { dir, version: installedVersion, integrity };
      const source = createMockSource(new Map([[packageId, info]]));
      const install = vi.spyOn(source, 'install');
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), '{}');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'project', projectRoot }, [packageId]);
      const before = await readMarketplaceLock(projectRoot, new DiagnosticCollector());
      info.version = requestedVersion;

      await expect(service.update({ scope: 'project', projectRoot }, [packageId]))
        .rejects.toMatchObject({ code: 'VERSION_NOT_HIGHER', installedVersion, requestedVersion });

      expect(install).toHaveBeenCalledTimes(1);
      expect(await readMarketplaceLock(projectRoot, new DiagnosticCollector())).toEqual(before);
    }

    it('installs platform-scope plugin packages in the shared store', async () => {
      const packageId = '@kb-labs/custom-plugin';
      const { dir, integrity } = await createPluginDir(tmpDir, 'platform-plugin', packageId);
      const source: PackageSource = {
        async resolve(): Promise<ResolvedPackage> {
          return { id: packageId, version: '1.0.0', integrity, source: 'marketplace', primaryKind: 'plugin' };
        },
        async install(): Promise<InstalledPackage> { throw new Error('platform plugin must use the extension store'); },
        async remove() {},
        async commitInstall() {},
        async rollbackInstall() {},
      };
      const sourceInstall = vi.spyOn(source, 'install');
      const storeResolve = vi.fn(async () => {
        return {
          entry: {
            schema: 'kb.store-entry/1' as const,
            name: packageId,
            version: '1.0.0',
            kind: 'plugin' as const,
            integrity,
            artifactSha256: 'a'.repeat(64),
            installedAt: new Date().toISOString(),
          },
          packageRoot: dir,
          entryDir: path.join(tmpDir, 'store', 'entries', 'platform-plugin'),
        };
      });
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        resolve: storeResolve,
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source, extensionStore: store });

      const result = await service.install({ scope: 'platform' }, [packageId]);

      expect(sourceInstall).not.toHaveBeenCalled();
      expect(storeResolve).toHaveBeenCalledOnce();
      expect(result.installed[0]?.primaryKind).toBe('plugin');
    });

    it('forwards per-request Registry artifact headers to the extension store', async () => {
      const packageId = '@kb-labs/shared-token-plugin';
      const { dir, integrity } = await createPluginDir(tmpDir, 'shared-token-plugin', packageId);
      const artifactUrl = 'https://registry.fixture.test/packages/author/plugin/1.0.0.tgz';
      const token = `kbrt_${crypto.randomBytes(16).toString('hex')}`;
      const createSource = (shareToken?: string): PackageSource => Object.assign(
        createMockSource(new Map([[packageId, { dir, version: '1.0.0', integrity }]])),
        {
          getArtifactRequestHeaders: vi.fn(() => shareToken ? { 'X-Share-Token': shareToken } : {}),
          ...(shareToken ? {} : { withShareToken: (nextToken: string) => createSource(nextToken) }),
          resolve: async (spec: string): Promise<ResolvedPackage> => ({
            id: spec,
            version: '1.0.0',
            integrity,
            source: 'marketplace',
            primaryKind: 'plugin',
            downloadUrl: artifactUrl,
          }),
        },
      );
      const storeResolve = vi.fn(async () => ({
        entry: {
          schema: 'kb.store-entry/1' as const,
          name: packageId,
          version: '1.0.0',
          kind: 'plugin' as const,
          integrity,
          artifactSha256: 'a'.repeat(64),
          installedAt: new Date().toISOString(),
        },
        packageRoot: dir,
        entryDir: path.join(tmpDir, 'store', 'entries', 'shared-token-plugin'),
      }));
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        resolve: storeResolve,
        async listEntries() { return []; },
      };
      const source = asMarketplaceSource(createSource(), 'registry');
      const service = makeMarketplaceService({ platformRoot: tmpDir, sources: [source], extensionStore: store });

      await service.install({ scope: 'platform' }, [packageId], { shareToken: token });

      expect(storeResolve).toHaveBeenCalledWith(expect.objectContaining({
        spec: artifactUrl,
        artifactHeaders: { 'X-Share-Token': token },
      }));
    });

    // case: S-300.1
    it('leaves dependency registry routing to the platform package manager config', async () => {
      const packageId = '@kb-labs/test-plugin';
      const { dir, integrity } = await createPluginDir(tmpDir, 'registry-dependencies', packageId);
      const source = Object.assign(
        createMockSource(new Map([[packageId, { dir, version: '1.0.0', integrity }]])),
        { dependencyRegistryUrl: 'https://marketplace-source-a.fixture' },
      );
      const marketplaceTarballUrl = 'https://marketplace-source-a.fixture/platform-plugin.tgz';
      vi.spyOn(source, 'resolve').mockResolvedValue({
        id: packageId,
        version: '1.0.0',
        integrity,
        source: 'marketplace',
        primaryKind: 'plugin',
        downloadUrl: marketplaceTarballUrl,
      });
      const storeResolve = vi.fn(async (_request: InstallPackageRequest) => ({
        entry: {
          schema: 'kb.store-entry/1' as const,
          name: packageId,
          version: '1.0.0',
          kind: 'plugin' as const,
          integrity,
          artifactSha256: 'a'.repeat(64),
          installedAt: new Date().toISOString(),
        },
        packageRoot: dir,
        entryDir: path.join(tmpDir, 'store', 'entries', 'registry-dependencies'),
      }));
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        resolve: storeResolve,
        async listEntries() { return []; },
      };

      await makeMarketplaceService({ platformRoot: tmpDir, source, extensionStore: store })
        .install({ scope: 'platform' }, [packageId]);

      expect(storeResolve).toHaveBeenCalledOnce();
      expect(storeResolve).toHaveBeenCalledWith(expect.objectContaining({ spec: marketplaceTarballUrl }));
      expect(storeResolve.mock.calls[0]?.[0]).not.toHaveProperty('registryUrl');
      expect(storeResolve.mock.calls[0]?.[0]).toMatchObject({ usePlatformNpmrc: true, requireExplicitSpec: true });
    });

    // case: S-010.8
    it('uses the configured npm source for project-scope plugin dependencies', async () => {
      const packageId = '@kb-labs/test-project-plugin';
      const registryUrl = 'https://npm.fixture.example';
      const { dir, integrity } = await createPluginDir(tmpDir, 'project-registry-dependencies', packageId);
      const source = Object.assign(
        createMockSource(new Map([[packageId, { dir, version: '1.0.0', integrity }]])),
        { dependencyRegistryUrl: registryUrl },
      );
      const storeResolve = vi.fn(async (_request: InstallPackageRequest) => ({
        entry: {
          schema: 'kb.store-entry/1' as const,
          name: packageId,
          version: '1.0.0',
          kind: 'plugin' as const,
          integrity,
          artifactSha256: 'a'.repeat(64),
          installedAt: new Date().toISOString(),
        },
        packageRoot: dir,
        entryDir: path.join(tmpDir, 'store', 'entries', 'project-registry-dependencies'),
      }));
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        resolve: storeResolve,
        async listEntries() { return []; },
      };
      const projectRoot = path.join(tmpDir, 'project-registry-dependencies');
      await fs.mkdir(projectRoot);

      await makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source, extensionStore: store })
        .install({ scope: 'project', projectRoot }, [packageId]);

      expect(storeResolve).toHaveBeenCalledWith(expect.objectContaining({ registryUrl }));
      expect(storeResolve.mock.calls[0]?.[0]).not.toHaveProperty('usePlatformNpmrc');
      expect(storeResolve.mock.calls[0]?.[0]).not.toHaveProperty('requireExplicitSpec');
    });

    it('keeps platform adapters in the platform package graph', async () => {
      const packageId = '@kb-labs/adapters-test';
      const packageRoot = await createAdapterDir(tmpDir, 'platform-adapter', packageId);
      const source: PackageSource = {
        async resolve(): Promise<ResolvedPackage> {
          return { id: packageId, version: '1.0.0', integrity: 'sha256-fixture', source: 'marketplace', primaryKind: 'adapter' };
        },
        async install(): Promise<InstalledPackage> {
          return { id: packageId, version: '1.0.0', packageRoot, integrity: 'sha256-fixture', artifactSha256: 'a'.repeat(64) };
        },
        async remove() {},
        async commitInstall() {},
        async rollbackInstall() {},
      };
      const sourceInstall = vi.spyOn(source, 'install');
      const storeResolve = vi.fn(async () => { throw new Error('Platform adapters must not use the plugin store'); });
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        resolve: storeResolve,
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source, extensionStore: store });

      const result = await service.install({ scope: 'platform' }, [packageId]);

      expect(sourceInstall).toHaveBeenCalledOnce();
      expect(storeResolve).not.toHaveBeenCalled();
      expect(result.installed[0]?.primaryKind).toBe('adapter');
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.adapters?.[packageId]).toMatchObject({
        source: 'marketplace',
        resolvedPath: './packages/platform-adapter',
      });
    });

    it('rejects an adapter package whose manifest identity differs from its package name', async () => {
      const packageId = '@kb-labs/adapter-identity-mismatch';
      const packageRoot = await createAdapterDir(tmpDir, 'adapter-identity-mismatch', packageId, '@kb-labs/other-adapter');
      const source: PackageSource = {
        async resolve() {
          return { id: packageId, version: '1.0.0', integrity: 'sha256-mismatch', source: 'marketplace', primaryKind: 'adapter' };
        },
        async install() {
          return { id: packageId, version: '1.0.0', packageRoot, integrity: 'sha256-mismatch' };
        },
        async remove() {},
        async commitInstall() {},
        async rollbackInstall() {},
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const { InvalidEntityError } = await import('../marketplace-service.js');

      await expect(service.install({ scope: 'platform' }, [packageId])).rejects.toBeInstanceOf(InvalidEntityError);
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.adapters?.[packageId]).toBeUndefined();
    });

    // case: S-293.4
    it('refuses to uninstall an adapter selected for a platform slot', async () => {
      const packageId = '@kb-labs/selected-adapter';
      const packageRoot = await createAdapterDir(tmpDir, 'selected-adapter', packageId);
      const source: PackageSource = {
        async resolve() {
          return { id: packageId, version: '1.0.0', integrity: 'sha256-selected', source: 'marketplace', primaryKind: 'adapter' };
        },
        async install() {
          return { id: packageId, version: '1.0.0', packageRoot, integrity: 'sha256-selected', artifactSha256: 'a'.repeat(64) };
        },
        remove: vi.fn(async () => undefined),
        async commitInstall() {},
        async rollbackInstall() {},
      };
      const service = makeMarketplaceService({
        platformRoot: tmpDir,
        source,
        resolveSelectedAdapterSlot: async (id) => id === packageId ? 'llm' : null,
      });
      await service.install({ scope: 'platform' }, [packageId]);

      await expect(service.uninstall({ scope: 'platform' }, [packageId])).rejects.toMatchObject({
        envelope: createErrorEnvelope('KB_MARKETPLACE_ADAPTER_SELECTED', {
          details: { package: packageId, slot: 'llm' },
        }),
      });
      expect(source.remove).not.toHaveBeenCalled();
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.adapters?.[packageId]).toBeDefined();
    });

    it('installs multiple plugins in one call', async () => {
      const { dir: dir1, integrity: int1 } = await createPluginDir(tmpDir, 'a', '@kb-labs/a');
      const { dir: dir2, integrity: int2 } = await createPluginDir(tmpDir, 'b', '@kb-labs/b', '2.0.0');
      const source = createMockSource(new Map([
        ['@kb-labs/a', { dir: dir1, version: '1.0.0', integrity: int1 }],
        ['@kb-labs/b', { dir: dir2, version: '2.0.0', integrity: int2 }],
      ]));

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const result = await service.install({ scope: "platform" }, ['@kb-labs/a', '@kb-labs/b']);

      expect(result.installed).toHaveLength(2);
      expect(result.installed.map(e => e.id).sort()).toEqual(['@kb-labs/a', '@kb-labs/b']);

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(Object.keys(lock!.plugins)).toHaveLength(2);
    });

    it('serializes concurrent mutations for the same marketplace scope', async () => {
      const { dir: dir1, integrity: int1 } = await createPluginDir(tmpDir, 'serial-a', '@kb-labs/serial-a');
      const { dir: dir2, integrity: int2 } = await createPluginDir(tmpDir, 'serial-b', '@kb-labs/serial-b');
      const packages = new Map([
        ['@kb-labs/serial-a', { dir: dir1, version: '1.0.0', integrity: int1 }],
        ['@kb-labs/serial-b', { dir: dir2, version: '1.0.0', integrity: int2 }],
      ]);
      const source = createMockSource(packages);
      let active = 0;
      let maxActive = 0;
      const originalInstall = source.install;
      source.install = async (...args) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>(resolve => {
          setTimeout(resolve, 20);
        });
        try {
          return await originalInstall(...args);
        } finally {
          active--;
        }
      };

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await Promise.all([
        service.install({ scope: 'platform' }, ['@kb-labs/serial-a']),
        service.install({ scope: 'platform' }, ['@kb-labs/serial-b']),
      ]);

      expect(maxActive).toBe(1);
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(Object.keys(lock!.plugins).sort()).toEqual(['@kb-labs/serial-a', '@kb-labs/serial-b']);
    });

    it('catches afterInstall hook errors as warnings', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'hook-fail', '@kb-labs/hook-fail');
      const source = createMockSource(
        new Map([['@kb-labs/hook-fail', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      // Register a strategy with a failing afterInstall hook
      service.registerStrategy({
        kind: 'plugin',
        async detectKind() { return 'plugin'; },
        async extractProvides() { return ['plugin']; },
        async afterInstall() { throw new Error('hook-boom'); },
      });

      const result = await service.install({ scope: "platform" }, ['@kb-labs/hook-fail']);

      expect(result.installed).toHaveLength(1);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('hook-boom');
    });

    it('B-021: rejects a package with no detectable KB Labs entity kind', async () => {
      // Installing a plain npm package (no kb manifest) must FAIL LOUDLY,
      // not silently record it as a 'plugin'. This is what happened with
      // `install mind` fetching the unrelated npm `mind` library.
      const { dir, integrity } = await createNonKbPackageDir(tmpDir, 'mind', 'mind');
      const source = createMockSource(
        new Map([['mind', { dir, version: '0.0.2', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      const { InvalidEntityError } = await import('../marketplace-service.js');
      await expect(
        service.install({ scope: 'platform' }, ['mind']),
      ).rejects.toBeInstanceOf(InvalidEntityError);

      // Lock must NOT contain the bogus entry.
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.plugins['mind']).toBeUndefined();
    });

    // case: S-220.11
    it('rolls back package-manager state when adapter validation fails after installation', async () => {
      const packageRoot = path.join(tmpDir, 'packages', 'broken-adapter');
      await fs.mkdir(packageRoot, { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
        name: '@kb-labs/broken-adapter', version: '1.0.0', type: 'module', kb: { adapter: { manifest: './manifest.mjs' } },
      }));
      await fs.writeFile(path.join(packageRoot, 'manifest.mjs'), 'export const manifest = { schema: "kb.adapter/1", implements: "ICache" };');
      const state = { installed: false, committed: false };
      const source: PackageSource = {
        async resolve(): Promise<ResolvedPackage> {
          return { id: '@kb-labs/broken-adapter', version: '1.0.0', integrity: 'sha256-fixture', source: 'marketplace', primaryKind: 'adapter' };
        },
        async install(pkg): Promise<InstalledPackage> {
          state.installed = true;
          return { id: pkg.id, version: pkg.version, packageRoot, integrity: pkg.integrity, artifactSha256: 'a'.repeat(64) };
        },
        async remove() {},
        async commitInstall() { state.committed = true; },
        async rollbackInstall() { state.installed = false; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      await expect(service.install({ scope: 'platform' }, ['@kb-labs/broken-adapter']))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });

      expect(state).toEqual({ installed: false, committed: false });
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.adapters?.['@kb-labs/broken-adapter']).toBeUndefined();
    });

    // case: S-220.11
    it('restores the exact prior lock and manifest cache when install commit fails', async () => {
      const packageId = '@kb-labs/commit-failure-adapter';
      const packageRoot = await createAdapterDir(tmpDir, 'commit-failure-adapter', packageId);
      await fs.writeFile(path.join(packageRoot, 'dist', 'index.js'), `export const manifest = ${JSON.stringify({
        schema: 'kb.adapter/1', manifestVersion: '1.0.0', id: packageId, name: packageId,
        version: '1.0.0', type: 'core', implements: 'ITestAdapter', networkRequired: false,
      })};`);
      const source = createMockSource(new Map([[packageId, {
        dir: packageRoot,
        version: '1.0.0',
        integrity: 'sha256-fixture',
      }]]));
      vi.spyOn(source, 'commitInstall').mockRejectedValueOnce(new Error('candidate activation failed'));

      const lockPath = path.join(tmpDir, '.kb', 'marketplace.lock');
      const cachePath = path.join(tmpDir, '.kb', 'marketplace.manifests.json');
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      const lockBefore = '{\n  "schema": "kb.marketplace/3",\n  "plugins": {},\n  "adapters": {}\n}\n';
      const cacheBefore = '{\n  "schema": "kb.marketplace.manifests/1",\n  "entries": {"preserved": {"id": "preserved"}}\n}\n';
      await fs.writeFile(lockPath, lockBefore);
      await fs.writeFile(cachePath, cacheBefore);

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await expect(service.install({ scope: 'platform' }, [packageId])).rejects.toThrow('candidate activation failed');

      expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBefore);
      expect(await fs.readFile(cachePath, 'utf8')).toBe(cacheBefore);
    });
  });

  // ── uninstall ────────────────────────────────────────────────────────

  describe('uninstall', () => {
    it('rejects an absent project package instead of reporting removal', async () => {
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(projectRoot);
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot });
      await expect(service.uninstall({ scope: 'project', projectRoot }, ['missing']))
        .rejects.toMatchObject({ envelope: createErrorEnvelope('KB_PLUGIN_NOT_INSTALLED', {
          details: { package: 'missing', scope: 'project', scopeDescription: 'this project' },
        }) });
      await expect(service.uninstall({ scope: 'platform' }, ['missing']))
        .rejects.toMatchObject({ envelope: createErrorEnvelope('KB_PLUGIN_NOT_INSTALLED', {
          details: { package: 'missing', scope: 'platform', scopeDescription: 'the platform' },
        }) });
    });

    it('removes plugin from lock and cache', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'to-remove', '@kb-labs/to-remove');
      const removeSpy = vi.fn();
      const source: PackageSource = {
        ...createMockSource(new Map([['@kb-labs/to-remove', { dir, version: '1.0.0', integrity }]])),
        remove: removeSpy,
      };

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/to-remove']);

      // Verify installed
      let lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/to-remove']).toBeDefined();

      // Uninstall
      await service.uninstall({ scope: "platform" }, ['@kb-labs/to-remove']);

      lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/to-remove']).toBeUndefined();
      expect(removeSpy).toHaveBeenCalledWith('@kb-labs/to-remove', tmpDir);
    });

    it('uninstalls multiple plugins', async () => {
      const { dir: d1, integrity: i1 } = await createPluginDir(tmpDir, 'x', '@kb-labs/x');
      const { dir: d2, integrity: i2 } = await createPluginDir(tmpDir, 'y', '@kb-labs/y');
      const source = createMockSource(new Map([
        ['@kb-labs/x', { dir: d1, version: '1.0.0', integrity: i1 }],
        ['@kb-labs/y', { dir: d2, version: '1.0.0', integrity: i2 }],
      ]));

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/x', '@kb-labs/y']);
      await service.uninstall({ scope: "platform" }, ['@kb-labs/x', '@kb-labs/y']);

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(Object.keys(lock!.plugins)).toHaveLength(0);
    });
  });

  // ── link / unlink ────────────────────────────────────────────────────

  describe('link', () => {
    // case: S-294.3
    it('links and removes a local platform adapter without mutating its package', async () => {
      const packageId = '@kb-labs/adapters-local-test';
      const dir = await createAdapterDir(tmpDir, 'local-adapter', packageId);
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()) });

      const result = await service.link({ scope: 'platform' }, path.relative(tmpDir, dir));
      expect(result).toMatchObject({ id: packageId, primaryKind: 'adapter', source: 'local' });
      expect((await service.list({ scope: 'platform' }, { kind: 'adapter' })).map(entry => entry.id)).toContain(packageId);
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector()))?.adapters?.[packageId]).toMatchObject({
        source: 'local', link: './packages/local-adapter', enabled: true,
      });

      await service.unlink({ scope: 'platform' }, packageId);
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector()))?.adapters?.[packageId]).toBeUndefined();
      expect(JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).name).toBe(packageId);
    });

    it('links a local plugin directory', async () => {
      const { dir } = await createPluginDir(tmpDir, 'local-plugin', '@kb-labs/local-plugin');
      const source = createMockSource(new Map());

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const result = await service.link({ scope: "platform" }, path.relative(tmpDir, dir));

      expect(result.id).toBe('@kb-labs/local-plugin');
      expect(result.version).toBe('1.0.0');
      expect(result.primaryKind).toBe('plugin');
      expect(result.provides).toContain('cli-command');

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/local-plugin']).toBeDefined();
      expect(lock!.plugins['@kb-labs/local-plugin']!.source).toBe('local');
    });

    it('links an unbuilt scaffold package from its validated source manifest', async () => {
      const dir = path.join(tmpDir, 'local-plugin-entry');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: '@kb-labs/local-plugin',
          version: '0.1.0',
          kb: { adapter: { manifest: './dist/manifest.js' } },
        }),
      );
      const source = createMockSource(new Map());
      const manifest = {
        schema: 'kb.plugin/3',
        id: '@kb-labs/local-plugin',
        version: '0.1.0',
        display: { name: 'local-plugin', description: 'source manifest' },
        cli: { commands: [{ path: 'local-plugin ping', handler: './ping.js' }] },
      };

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const result = await service.link(
        { scope: 'platform' },
        path.relative(tmpDir, dir),
        manifest,
      );

      expect(result.id).toBe('@kb-labs/local-plugin');
      expect(result.primaryKind).toBe('plugin');
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/local-plugin']).toBeDefined();
    });

    it('rejects path outside workspace root (path traversal)', async () => {
      const source = createMockSource(new Map());
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      await expect(service.link({ scope: "platform" }, '../../etc/passwd')).rejects.toThrow('outside platform root');
    });
  });

  describe('unlink', () => {
    it('removes linked plugin from lock', async () => {
      const { dir } = await createPluginDir(tmpDir, 'to-unlink', '@kb-labs/to-unlink');
      const source = createMockSource(new Map());

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.link({ scope: "platform" }, path.relative(tmpDir, dir));
      await service.unlink({ scope: "platform" }, '@kb-labs/to-unlink');

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/to-unlink']).toBeUndefined();
    });
  });

  // ── enable / disable ─────────────────────────────────────────────────

  describe('enable / disable', () => {
    it('enables a disabled plugin', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'toggle', '@kb-labs/toggle');
      const source = createMockSource(
        new Map([['@kb-labs/toggle', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/toggle']);

      await service.disable({ scope: "platform" }, '@kb-labs/toggle');
      let lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/toggle']!.enabled).toBe(false);

      await service.enable({ scope: "platform" }, '@kb-labs/toggle');
      lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/toggle']!.enabled).toBe(true);
    });

    it('throws when enabling a non-existent package', async () => {
      const source = createMockSource(new Map());
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      await expect(service.enable({ scope: "platform" }, '@kb-labs/ghost')).rejects.toMatchObject({
        envelope: { code: 'KB_PLUGIN_NOT_INSTALLED', details: { package: '@kb-labs/ghost' } },
      });
    });

    // case: S-011.6
    it('throws when disabling a non-existent package', async () => {
      const source = createMockSource(new Map());
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      await expect(service.disable({ scope: "platform" }, '@kb-labs/ghost')).rejects.toMatchObject({
        envelope: { code: 'KB_PLUGIN_NOT_INSTALLED', details: { package: '@kb-labs/ghost' } },
      });
    });
  });

  // ── list / getEntry ──────────────────────────────────────────────────

  describe('list / getEntry', () => {
    it('lists installed plugins', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'listed', '@kb-labs/listed');
      const source = createMockSource(
        new Map([['@kb-labs/listed', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/listed']);

      const list = await service.list({ scope: "platform" });
      expect(list).toHaveLength(1);
      expect(list[0]!.id).toBe('@kb-labs/listed');
    });

    it('filters by kind', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'filter-me', '@kb-labs/filter-me');
      const source = createMockSource(
        new Map([['@kb-labs/filter-me', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/filter-me']);

      const plugins = await service.list({ scope: "platform" }, { kind: 'plugin' });
      expect(plugins).toHaveLength(1);

      const adapters = await service.list({ scope: "platform" }, { kind: 'adapter' });
      expect(adapters).toHaveLength(0);
    });

    it('returns empty list when no lock file', async () => {
      const source = createMockSource(new Map());
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      const list = await service.list({ scope: "platform" });
      expect(list).toEqual([]);
    });

    it('getEntry returns entry or null', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'entry-get', '@kb-labs/entry-get');
      const source = createMockSource(
        new Map([['@kb-labs/entry-get', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/entry-get']);

      const entry = await service.getEntry({ scope: "platform" }, '@kb-labs/entry-get');
      expect(entry).not.toBeNull();
      expect(entry).toMatchObject({ version: '1.0.0' });

      const missing = await service.getEntry({ scope: "platform" }, '@kb-labs/ghost');
      expect(missing).toBeNull();
    });

    // case: S-220.13
    it('lists plugins and adapters without throwing KB_ADAPTER_MANIFEST_LOAD when a lock adapter is unbuilt, allows uninstalling an unassigned broken adapter, and skips unbuilt adapters during workspace sync', async () => {
      await createPluginDir(tmpDir, 'listed-plugin', '@kb-labs/listed-plugin');
      await createAdapterDir(tmpDir, 'built-adapter', '@kb-labs/built-adapter');

      const unbuiltDir = path.join(tmpDir, 'packages', 'unbuilt-adapter');
      await fs.mkdir(unbuiltDir, { recursive: true });
      await fs.writeFile(path.join(unbuiltDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/unbuilt-adapter',
        version: '1.0.0',
        description: 'Unbuilt adapter',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }));

      await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/listed-plugin': {
            link: './packages/listed-plugin',
            enabled: true,
            source: 'local',
          },
        },
        adapters: {
          '@kb-labs/built-adapter': {
            source: 'platform',
            version: '1.0.0',
            integrity: 'sha256-built',
            resolvedPath: './packages/built-adapter',
            enabled: true,
          },
          '@kb-labs/unbuilt-adapter': {
            source: 'platform',
            version: '1.0.0',
            integrity: 'sha256-unbuilt',
            resolvedPath: './packages/unbuilt-adapter',
            enabled: true,
          },
        },
      }));

      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()) });

      const plugins = await service.list({ scope: 'platform' }, { kind: 'plugin' });
      expect(plugins.map(entry => entry.id)).toEqual(['@kb-labs/listed-plugin']);

      const adapters = await service.list({ scope: 'platform' }, { kind: 'adapter' });
      expect(adapters.map(entry => entry.id).sort()).toEqual(['@kb-labs/built-adapter', '@kb-labs/unbuilt-adapter']);
      expect(adapters.find(entry => entry.id === '@kb-labs/unbuilt-adapter')).toMatchObject({
        primaryKind: 'adapter',
        description: 'Unbuilt adapter',
      });

      const all = await service.list({ scope: 'platform' });
      expect(all.map(entry => entry.id).sort()).toEqual([
        '@kb-labs/built-adapter',
        '@kb-labs/listed-plugin',
        '@kb-labs/unbuilt-adapter',
      ]);

      // Selected adapter slot protection must still block uninstalling an unbuilt adapter.
      const protectedService = makeMarketplaceService({
        platformRoot: tmpDir,
        source: createMockSource(new Map()),
        resolveSelectedAdapterSlot: async (packageId) => packageId === '@kb-labs/unbuilt-adapter' ? 'cache' : null,
      });
      await expect(protectedService.uninstall({ scope: 'platform' }, ['@kb-labs/unbuilt-adapter']))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_ADAPTER_SELECTED' } });

      // Unassigned broken/unbuilt adapter can be uninstalled cleanly.
      await service.uninstall({ scope: 'platform' }, ['@kb-labs/unbuilt-adapter']);
      const lockAfterUninstall = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lockAfterUninstall?.adapters?.['@kb-labs/unbuilt-adapter']).toBeUndefined();
      expect(lockAfterUninstall?.adapters?.['@kb-labs/built-adapter']).toBeDefined();

      // Workspace sync skips unbuilt adapters without aborting sibling valid packages.
      const unbuiltScanDir = path.join(tmpDir, 'packages', 'unbuilt-scan-adapter');
      await fs.mkdir(unbuiltScanDir, { recursive: true });
      await fs.writeFile(path.join(unbuiltScanDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/unbuilt-scan-adapter',
        version: '1.0.0',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }));
      await createPluginDir(tmpDir, 'sibling-plugin', '@kb-labs/sibling-plugin');

      const syncResult = await service.sync({ scope: 'platform' }, { include: ['packages/*'] });
      expect(syncResult.added.map(item => item.id)).toContain('@kb-labs/sibling-plugin');
      expect(syncResult.skipped).toContainEqual({
        id: '@kb-labs/unbuilt-scan-adapter',
        reason: 'adapter manifest could not be loaded',
      });
    });

    // case: S-220.13
    it('blocks uninstalling an adapter selected via entry.package and tolerates unreadable adapter manifests', async () => {
      const registryAdapterDir = path.join(tmpDir, 'node_modules', '@kb-labs', 'adapters-redis');
      await fs.mkdir(registryAdapterDir, { recursive: true });
      await fs.writeFile(path.join(registryAdapterDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-redis',
        version: '1.0.0',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }));

      const unreadableAdapterDir = path.join(tmpDir, 'packages', 'unreadable-adapter');
      await fs.mkdir(path.join(unreadableAdapterDir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(unreadableAdapterDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/unreadable-adapter',
        version: '1.0.0',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }));
      const unreadableManifestPath = path.join(unreadableAdapterDir, 'dist', 'manifest.js');
      await fs.writeFile(unreadableManifestPath, 'export const manifest = { id: "unreadable-adapter", implements: "cache" };\n');
      await fs.chmod(unreadableManifestPath, 0o000);

      try {
        const lockRoot = path.join(tmpDir, '.kb');
        await fs.mkdir(lockRoot, { recursive: true });
        await fs.writeFile(path.join(lockRoot, 'marketplace.lock'), JSON.stringify({
          schema: 'kb.marketplace/3',
          plugins: {},
          adapters: {
            'redis-cache': {
              source: 'marketplace',
              marketplaceSource: 'npm',
              signatureStatus: 'unsigned',
              package: '@kb-labs/adapters-redis',
              resolvedPath: './node_modules/@kb-labs/adapters-redis',
              version: '1.0.0',
              integrity: 'sha256-YWJj',
              artifactSha256: 'a'.repeat(64),
              primaryKind: 'adapter',
              provides: ['adapter'],
              enabled: true,
            },
            '@kb-labs/unreadable-adapter': {
              source: 'local',
              link: './packages/unreadable-adapter',
              version: '1.0.0',
              enabled: true,
            },
          },
        }));

        const protectedService = makeMarketplaceService({
          platformRoot: tmpDir,
          allowLocalPaths: true,
          source: createMockSource(new Map()),
          resolveSelectedAdapterSlot: async (id) => id === '@kb-labs/adapters-redis' ? 'cache' : null,
        });

        // Slot bound to artifact package name is reported on list and blocks uninstall by canonical ID.
        const listedAdapters = await protectedService.list({ scope: 'platform' }, { kind: 'adapter' });
        const redisEntry = listedAdapters.find((item) => item.id === 'redis-cache');
        expect(redisEntry?.adapterMeta?.activeSlots).toEqual(['cache']);
        await expect(protectedService.uninstall({ scope: 'platform' }, ['redis-cache']))
          .rejects.toMatchObject({
            envelope: {
              code: 'KB_MARKETPLACE_ADAPTER_SELECTED',
              details: { package: 'redis-cache', slot: 'cache' },
            },
          });
        const lockAfterRefusal = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
        expect(lockAfterRefusal?.adapters?.['redis-cache']).toBeDefined();

        // Install/link still fail closed on unreadable adapter manifests.
        await expect(protectedService.link({ scope: 'platform' }, unreadableAdapterDir))
          .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });

        // Read-only listing, workspace sync, and unselected uninstall tolerate unreadable adapter manifests.
        const listedAll = await protectedService.list({ scope: 'platform' });
        expect(listedAll.map((item) => item.id).sort()).toEqual([
          '@kb-labs/unreadable-adapter',
          'redis-cache',
        ]);

        // Even when the entire package directory is unreadable (EACCES on package.json), listing and uninstall succeed.
        await fs.chmod(unreadableAdapterDir, 0o000);
        try {
          const listedInaccessible = await protectedService.list({ scope: 'platform' });
          expect(listedInaccessible.map((item) => item.id).sort()).toEqual([
            '@kb-labs/unreadable-adapter',
            'redis-cache',
          ]);
        } finally {
          await fs.chmod(unreadableAdapterDir, 0o755);
        }

        const syncScanDir = path.join(tmpDir, 'scan-packages', 'unreadable-scan-adapter');
        await fs.mkdir(path.join(syncScanDir, 'dist'), { recursive: true });
        await fs.writeFile(path.join(syncScanDir, 'package.json'), JSON.stringify({
          name: '@kb-labs/unreadable-scan-adapter',
          version: '1.0.0',
          kb: { adapter: { manifest: './dist/manifest.js' } },
        }));
        const unreadableScanManifestPath = path.join(syncScanDir, 'dist', 'manifest.js');
        await fs.writeFile(unreadableScanManifestPath, 'export const manifest = { id: "unreadable-scan-adapter" };\n');
        await fs.chmod(unreadableScanManifestPath, 0o000);
        try {
          const syncResult = await protectedService.sync({ scope: 'platform' }, { include: ['scan-packages/*'] });
          expect(syncResult.skipped).toContainEqual({
            id: '@kb-labs/unreadable-scan-adapter',
            reason: 'adapter manifest could not be loaded',
          });
        } finally {
          await fs.chmod(unreadableScanManifestPath, 0o644);
        }

        await protectedService.uninstall({ scope: 'platform' }, ['@kb-labs/unreadable-adapter']);
        const lockAfterUninstall = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
        expect(lockAfterUninstall?.adapters?.['@kb-labs/unreadable-adapter']).toBeUndefined();
      } finally {
        await fs.chmod(unreadableManifestPath, 0o644);
      }
    });

    // case: S-220.13
    it('persists local adapter package identity across link/sync for EACCES slot protection and fails closed for legacy entries without package', async () => {
      const localAdapterDir = path.join(tmpDir, 'packages', 'analytics-sqlite');
      await fs.mkdir(path.join(localAdapterDir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(localAdapterDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-analytics-sqlite',
        version: '2.0.0',
        kb: { adapter: { manifest: './dist/manifest.json' } },
      }));
      await fs.writeFile(path.join(localAdapterDir, 'dist', 'manifest.json'), JSON.stringify({
        schema: 'kb.adapter/1',
        id: 'analytics-sqlite',
        implements: 'analytics',
      }));

      const service = makeMarketplaceService({
        platformRoot: tmpDir,
        allowLocalPaths: true,
        source: createMockSource(new Map()),
        resolveSelectedAdapterSlot: async (id) => id === '@kb-labs/adapters-analytics-sqlite' ? 'analytics' : null,
      });

      const linked = await service.link({ scope: 'platform' }, localAdapterDir);
      expect(linked.id).toBe('analytics-sqlite');
      const lockAfterLink = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lockAfterLink?.adapters?.['analytics-sqlite']).toMatchObject({
        source: 'local',
        package: '@kb-labs/adapters-analytics-sqlite',
      });

      // Even after the adapter directory becomes unreadable, activeSlots and uninstall slot guard persist.
      await fs.chmod(localAdapterDir, 0o000);
      try {
        const listed = await service.list({ scope: 'platform' }, { kind: 'adapter' });
        expect(listed.find((item) => item.id === 'analytics-sqlite')?.adapterMeta?.activeSlots).toEqual(['analytics']);
        await expect(service.uninstall({ scope: 'platform' }, ['analytics-sqlite']))
          .rejects.toMatchObject({
            envelope: {
              code: 'KB_MARKETPLACE_ADAPTER_SELECTED',
              details: { package: 'analytics-sqlite', slot: 'analytics' },
            },
          });
      } finally {
        await fs.chmod(localAdapterDir, 0o755);
      }

      // Legacy local adapter entry WITHOUT persisted `package` fails closed whenever package identity cannot be resolved.
      const legacyDir = path.join(tmpDir, 'packages', 'legacy-adapter');
      await fs.mkdir(legacyDir, { recursive: true });
      await fs.writeFile(path.join(legacyDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-legacy',
        version: '1.0.0',
      }));
      const writeLegacyLock = async (persistedPackage?: string) => {
        await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
          schema: 'kb.marketplace/3',
          plugins: {},
          adapters: {
            'legacy-adapter': {
              source: 'local',
              link: './packages/legacy-adapter',
              ...(persistedPackage ? { package: persistedPackage } : {}),
              enabled: true,
            },
          },
        }));
      };
      const protectedLegacyService = makeMarketplaceService({
        platformRoot: tmpDir,
        allowLocalPaths: true,
        source: createMockSource(new Map()),
        resolveSelectedAdapterSlot: async (id) => id === '@kb-labs/adapters-legacy' ? 'cache' : null,
      });

      // Valid package.json -> blocked by selected slot protection.
      await writeLegacyLock();
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_ADAPTER_SELECTED', details: { package: 'legacy-adapter', slot: 'cache' } } });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // EACCES -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await fs.chmod(legacyDir, 0o000);
      try {
        await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
          .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      } finally {
        await fs.chmod(legacyDir, 0o755);
      }
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // Malformed JSON -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await fs.writeFile(path.join(legacyDir, 'package.json'), '{not-valid-json');
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // Missing name -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await fs.writeFile(path.join(legacyDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // Invalid npm package name -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await fs.writeFile(path.join(legacyDir, 'package.json'), JSON.stringify({ name: 'not a package', version: '1.0.0' }));
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // Non-ENOENT read error (EISDIR) -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await fs.rm(path.join(legacyDir, 'package.json'));
      await fs.mkdir(path.join(legacyDir, 'package.json'));
      try {
        await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
          .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      } finally {
        await fs.rm(path.join(legacyDir, 'package.json'), { recursive: true, force: true });
      }
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // Missing package.json (ENOENT) -> fails closed with KB_ADAPTER_MANIFEST_LOAD.
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      // WITH persisted `package`: malformed JSON still enforces slot protection, and unselected uninstall succeeds.
      await fs.writeFile(path.join(legacyDir, 'package.json'), '{not-valid-json');
      await writeLegacyLock('@kb-labs/adapters-legacy');
      await expect(protectedLegacyService.uninstall({ scope: 'platform' }, ['legacy-adapter']))
        .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_ADAPTER_SELECTED', details: { package: 'legacy-adapter', slot: 'cache' } } });
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeDefined();

      const unselectedService = makeMarketplaceService({
        platformRoot: tmpDir,
        allowLocalPaths: true,
        source: createMockSource(new Map()),
        resolveSelectedAdapterSlot: async () => null,
      });
      await unselectedService.uninstall({ scope: 'platform' }, ['legacy-adapter']);
      expect((await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform'))?.adapters?.['legacy-adapter']).toBeUndefined();

      // Sync backfills missing `package` identity on matching legacy adapter entries without overwriting enabled/pins.
      const syncLegacyDir = path.join(tmpDir, 'sync-adapters', 'legacy-sync');
      await fs.mkdir(path.join(syncLegacyDir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(syncLegacyDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-legacy-sync',
        version: '1.2.3',
        kb: { adapter: { manifest: './dist/manifest.json' } },
      }));
      await fs.writeFile(path.join(syncLegacyDir, 'dist', 'manifest.json'), JSON.stringify({
        schema: 'kb.adapter/1',
        id: 'legacy-sync',
        implements: 'cache',
      }));
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          'legacy-sync': {
            source: 'local',
            link: './sync-adapters/legacy-sync',
            enabled: false,
          },
        },
      }));
      await service.sync({ scope: 'platform' }, { include: ['sync-adapters/*'] });
      const lockAfterSync = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lockAfterSync?.adapters?.['legacy-sync']).toMatchObject({
        source: 'local',
        link: './sync-adapters/legacy-sync',
        package: '@kb-labs/adapters-legacy-sync',
        enabled: false,
      });

      // Unbuilt adapter with distinct lock key and npm name is matched by normalized path before manifest detection.
      const unbuiltDistinctDir = path.join(tmpDir, 'sync-adapters', 'unbuilt-distinct');
      await fs.mkdir(unbuiltDistinctDir, { recursive: true });
      await fs.writeFile(path.join(unbuiltDistinctDir, 'package.json'), JSON.stringify({
        name: '@kb-labs/adapters-unbuilt-distinct',
        version: '9.9.9',
        kb: { adapter: { manifest: './dist/missing.js' } },
      }));
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          'distinct-cache': {
            source: 'platform',
            version: '1.0.0',
            integrity: 'sha256-YWJj',
            resolvedPath: 'sync-adapters/unbuilt-distinct',
            enabled: false,
          },
        },
      }));
      await service.sync({ scope: 'platform' }, { include: ['sync-adapters/*'] });
      const lockAfterUnbuiltSync = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(lockAfterUnbuiltSync?.adapters?.['distinct-cache']).toEqual({
        source: 'platform',
        package: '@kb-labs/adapters-unbuilt-distinct',
        version: '1.0.0',
        integrity: 'sha256-YWJj',
        resolvedPath: 'sync-adapters/unbuilt-distinct',
        enabled: false,
      });

      // A malformed local plugin lock entry (no primaryKind) must NOT be misclassified as an adapter on AdapterManifestLoadError.
      const brokenPluginDir = path.join(tmpDir, 'plugins', 'broken-plugin');
      await fs.mkdir(brokenPluginDir, { recursive: true });
      await fs.writeFile(path.join(brokenPluginDir, 'package.json'), '{not valid json');
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/broken-plugin': {
            source: 'local',
            link: './plugins/broken-plugin',
            enabled: true,
          },
        },
        adapters: {},
      }));
      const adaptersOnly = await service.list({ scope: 'platform' }, { kind: 'adapter' });
      expect(adaptersOnly.find((entry) => entry.id === '@kb-labs/broken-plugin')).toBeUndefined();
    });
  });

  // ── doctor ───────────────────────────────────────────────────────────

  describe('doctor', () => {
    it('returns the catalogue-owned reinstall command for a lock without source provenance', async () => {
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()) });
      await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: { '@kb-labs/legacy-plugin': {
          source: 'marketplace', package: '@kb-labs/legacy-plugin', version: '1.0.0',
          integrity: 'sha512-YQ==', enabled: true,
        } },
      }));

      await expect(service.doctor({ scope: 'platform' })).rejects.toMatchObject({
        envelope: {
          code: 'KB_MARKETPLACE_PROVENANCE_REQUIRED',
          details: { package: '@kb-labs/legacy-plugin', scope: 'platform' },
          hint: expect.stringContaining('kb marketplace install @kb-labs/legacy-plugin --scope platform'),
        },
      });
    });

    // case: S-203.25
    it('does not compare marketplace pins to a local directory hash', async () => {
      const { dir } = await createPluginDir(tmpDir, 'marketplace-pinned', '@kb-labs/marketplace-pinned');
      const pin = `sha512-${Buffer.from('expected tarball').toString('base64')}`;
      const entry = {
        schema: 'kb.store-entry/1' as const,
        name: '@kb-labs/marketplace-pinned',
        version: '1.0.0',
        kind: 'plugin' as const,
        integrity: pin,
        installedAt: new Date().toISOString(),
      };
      const stored: ResolvedStoreEntry = { entry, packageRoot: dir, entryDir: path.join(tmpDir, 'store') };
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return stored; },
        async resolve() { return stored; },
        async listEntries() { return [entry]; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()), extensionStore: store });
      const lockRoot = path.join(tmpDir, '.kb');
      await fs.mkdir(lockRoot, { recursive: true });
      await fs.writeFile(path.join(lockRoot, 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/marketplace-pinned': {
            source: 'marketplace', package: '@kb-labs/marketplace-pinned', version: '1.0.0', integrity: pin,
            artifactSha256: 'a'.repeat(64),
            marketplaceSource: 'registry', signatureStatus: 'verified',
            enabled: true,
          },
        },
      }));

      const report = await service.doctor({ scope: 'platform' });

      expect(report.issues.some(issue => issue.message.startsWith('Integrity mismatch:'))).toBe(false);
    });

    // case: S-225.1
    it('resolves marketplace entries with resolvedPath even when absent from extensionStore, while missing store-backed entries remain errors', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'release-default-plugin', '@kb-labs/release-default-plugin');
      const relativeResolvedPath = path.relative(tmpDir, dir);
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return undefined; },
        async resolve() { throw new Error('unexpected resolve'); },
        async listEntries() { return []; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()), extensionStore: store });
      const lockRoot = path.join(tmpDir, '.kb');
      await fs.mkdir(lockRoot, { recursive: true });
      await fs.writeFile(path.join(lockRoot, 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/release-default-plugin': {
            source: 'marketplace',
            package: '@kb-labs/release-default-plugin',
            version: '1.0.0',
            integrity,
            artifactSha256: 'a'.repeat(64),
            marketplaceSource: 'npm',
            signatureStatus: 'unsigned',
            resolvedPath: relativeResolvedPath,
            enabled: true,
          },
          '@kb-labs/missing-store-plugin': {
            source: 'marketplace',
            package: '@kb-labs/missing-store-plugin',
            version: '1.0.0',
            integrity: `sha512-${Buffer.from('missing').toString('base64')}`,
            artifactSha256: 'b'.repeat(64),
            marketplaceSource: 'registry',
            signatureStatus: 'verified',
            enabled: true,
          },
        },
      }));

      const report = await service.doctor({ scope: 'platform' });

      expect(report.issues.some(issue => issue.packageId === '@kb-labs/release-default-plugin' && issue.diagnosticCode === 'PACKAGE_NOT_FOUND')).toBe(false);
      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        packageId: '@kb-labs/missing-store-plugin',
        diagnosticCode: 'PACKAGE_NOT_FOUND',
      }));
    });

    // case: S-433.1
    it('projects trustApprovalRequired=false for release-default adapters while preserving lock trust status', async () => {
      const writeAdapterFixture = async (pkgName: string, adapterId: string) => {
        const adapterRoot = path.join(tmpDir, 'node_modules', ...pkgName.split('/'));
        const manifestDir = path.join(adapterRoot, 'dist');
        await fs.mkdir(manifestDir, { recursive: true });
        await fs.writeFile(path.join(adapterRoot, 'package.json'), JSON.stringify({
          name: pkgName,
          version: '1.0.0',
          kb: { adapter: { manifest: './dist/adapter-manifest.js' } },
        }));
        await fs.writeFile(path.join(manifestDir, 'adapter-manifest.js'), `export const manifest = ${JSON.stringify({
          schema: 'kb.adapter/1',
          manifestVersion: '1.0.0',
          id: adapterId,
          name: adapterId,
          version: '1.0.0',
          type: 'core',
          implements: 'ITestAdapter',
          networkRequired: false,
        })};`);
      };
      await writeAdapterFixture('@kb-labs/release-default-adapter', 'release-default-adapter');
      await writeAdapterFixture('@kb-labs/unsigned-user-adapter', 'unsigned-user-adapter');

      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()) });
      await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          'release-default-adapter': {
            source: 'marketplace',
            package: '@kb-labs/release-default-adapter',
            version: '1.0.0',
            integrity: 'sha512-YWJj',
            artifactSha256: 'a'.repeat(64),
            marketplaceSource: 'npm',
            marketplaceSourceUrl: 'https://registry.npmjs.org',
            signatureStatus: 'unsigned',
            trust: 'untrusted',
            managedBy: 'release-default',
            primaryKind: 'adapter',
            provides: ['adapter'],
            resolvedPath: 'node_modules/@kb-labs/release-default-adapter',
            enabled: true,
          },
          'unsigned-user-adapter': {
            source: 'marketplace',
            package: '@kb-labs/unsigned-user-adapter',
            version: '1.0.0',
            integrity: 'sha512-ZGVm',
            artifactSha256: 'b'.repeat(64),
            marketplaceSource: 'npm',
            marketplaceSourceUrl: 'https://registry.npmjs.org',
            signatureStatus: 'unsigned',
            trust: 'untrusted',
            primaryKind: 'adapter',
            provides: ['adapter'],
            resolvedPath: 'node_modules/@kb-labs/unsigned-user-adapter',
            enabled: true,
          },
        },
      }));

      const entries = await service.list({ scope: 'platform' }, { kind: 'adapter' });
      expect(entries.find(e => e.id === 'release-default-adapter')).toMatchObject({
        trust: 'untrusted',
        managedBy: 'release-default',
        trustApprovalRequired: false,
        trustReason: 'release-default',
      });
      expect(entries.find(e => e.id === 'unsigned-user-adapter')).toMatchObject({
        trust: 'untrusted',
        trustApprovalRequired: true,
      });
    });

    // case: S-225.1
    it('reports a store pin mismatch with the reinstall remediation', async () => {
      const { dir } = await createPluginDir(tmpDir, 'marketplace-tampered', '@kb-labs/marketplace-tampered');
      const expected = `sha512-${Buffer.from('expected tarball').toString('base64')}`;
      const actual = `sha512-${Buffer.from('actual tarball').toString('base64')}`;
      const stored: ResolvedStoreEntry = {
        entry: {
          schema: 'kb.store-entry/1', name: '@kb-labs/marketplace-tampered', version: '1.0.0',
          kind: 'plugin', integrity: actual, installedAt: new Date().toISOString(),
        },
        packageRoot: dir,
        entryDir: path.join(tmpDir, 'store'),
      };
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { throw new IntegrityMismatchError({ plugin: stored.entry.name, expected, actual }); },
        async resolve() { return stored; },
        async listEntries() { return [stored.entry]; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()), extensionStore: store });
      const lockRoot = path.join(tmpDir, '.kb');
      await fs.mkdir(lockRoot, { recursive: true });
      await fs.writeFile(path.join(lockRoot, 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/marketplace-tampered': {
            source: 'marketplace', package: '@kb-labs/marketplace-tampered', version: '1.0.0', integrity: expected,
            artifactSha256: 'a'.repeat(64),
            marketplaceSource: 'registry', signatureStatus: 'verified',
            enabled: true,
          },
        },
      }));

      const report = await service.doctor({ scope: 'platform' });

      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        severity: 'error',
        packageId: '@kb-labs/marketplace-tampered',
        diagnosticCode: 'INTEGRITY_MISMATCH',
        message: expect.stringContaining(actual),
        remediation: 'Run "kb marketplace install @kb-labs/marketplace-tampered@1.0.0" to restore the pinned version',
      }));
    });

    it('returns ok: true when all packages are healthy', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'healthy', '@kb-labs/healthy');
      const source = createMockSource(
        new Map([['@kb-labs/healthy', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/healthy']);

      const report = await service.doctor({ scope: "platform" });
      expect(report.ok).toBe(true);
      expect(report.total).toBe(1);
      expect(report.provenance).toEqual([expect.objectContaining({
        packageId: '@kb-labs/healthy', source: 'npm', signatureStatus: 'unsigned', integrity,
      })]);
      // Info about missing signature is expected
      const errors = report.issues.filter(i => i.severity === 'error');
      expect(errors).toHaveLength(0);
    });

    it('reports error when package directory is missing', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'will-vanish', '@kb-labs/will-vanish');
      const source = createMockSource(
        new Map([['@kb-labs/will-vanish', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/will-vanish']);

      // Delete the package directory
      await fs.rm(dir, { recursive: true, force: true });

      const report = await service.doctor({ scope: "platform" });
      expect(report.ok).toBe(false);
      const error = report.issues.find(i => i.severity === 'error');
      expect(error).toBeDefined();
      expect(error!.message).toContain('not found');
      expect(error!.diagnosticCode).toBe('PACKAGE_NOT_FOUND');
    });

    // case: S-203.25
    it('preserves the policy diagnostic code, config path, and scoped repair command', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'policy-blocked', '@vendor/policy-blocked');
      const source = createMockSource(new Map([['@vendor/policy-blocked', { dir, version: '1.0.0', integrity }]]));
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(projectRoot, { recursive: true });
      const resolved = await source.resolve('@vendor/policy-blocked');
      const storeEntry = {
        schema: 'kb.store-entry/1' as const,
        name: resolved.id,
        version: resolved.version,
        kind: 'plugin' as const,
        integrity,
        artifactSha256: 'a'.repeat(64),
        installedAt: new Date().toISOString(),
      };
      const stored: ResolvedStoreEntry = { entry: storeEntry, packageRoot: dir, entryDir: path.join(tmpDir, 'store', 'entries', 'policy-blocked') };
      const store: IExtensionStore = {
        root: path.join(tmpDir, 'store'),
        casDir: path.join(tmpDir, 'store', 'cas'),
        entriesDir: path.join(tmpDir, 'store', 'entries'),
        async lookup() { return stored; },
        async resolve() { return stored; },
        async listEntries() { return [storeEntry]; },
      };
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source, extensionStore: store });
      await service.install({ scope: 'project', projectRoot }, ['@vendor/policy-blocked']);
      const configPath = path.join(projectRoot, '.kb', 'kb.config.json');
      await fs.writeFile(configPath, JSON.stringify({ plugins: { block: 7 } }));

      const report = await service.doctor({ scope: 'project', projectRoot });

      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        packageId: '@vendor/policy-blocked',
        diagnosticCode: 'PLUGIN_POLICY_TYPE_INVALID',
        path: configPath,
        message: expect.stringContaining('plugins.block must be an array'),
        remediation: expect.stringContaining('kb marketplace doctor --scope project'),
      }));
    });

    // Helper: update pinned lock integrity after intentionally mutating a fixture directory
    // so doctor proceeds past whole-package tree integrity verification to discovery diagnostics.
    async function rehashPluginPin(root: string, id: string, dir: string): Promise<void> {
      const lockPath = path.join(root, '.kb', 'marketplace.lock');
      const lock = JSON.parse(await fs.readFile(lockPath, 'utf8'));
      const hash = await computePackageIntegrity(dir);
      lock.plugins[id].integrity = hash;
      if (lock.plugins[id].treeIntegrity !== undefined) { lock.plugins[id].treeIntegrity = hash; }
      await fs.writeFile(lockPath, JSON.stringify(lock, null, 2));
    }

    // case: S-203.21
    it('reports discovery failures for enabled plugin entries with their diagnostic code', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'id-mismatch', '@kb-labs/id-mismatch');
      const source = createMockSource(new Map([['@kb-labs/id-mismatch', { dir, version: '1.0.0', integrity }]]));
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'platform' }, ['@kb-labs/id-mismatch']);
      await fs.writeFile(path.join(dir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3', id: '@kb-labs/other-id', version: '1.0.0',
      }));
      await rehashPluginPin(tmpDir, '@kb-labs/id-mismatch', dir);

      const report = await service.doctor({ scope: 'platform' });
      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        packageId: '@kb-labs/id-mismatch',
        severity: 'error',
        diagnosticCode: 'PLUGIN_ID_MISMATCH',
      }));
    });

    // case: S-203.21
    it('lists enabled plugins with missing command handlers and their discovery code', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'missing-handler', '@kb-labs/missing-handler');
      const source = createMockSource(new Map([['@kb-labs/missing-handler', { dir, version: '1.0.0', integrity }]]));
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'platform' }, ['@kb-labs/missing-handler']);
      await fs.rm(path.join(dir, 'dist', 'h.js'));
      await rehashPluginPin(tmpDir, '@kb-labs/missing-handler', dir);

      const report = await service.doctor({ scope: 'platform' });
      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        packageId: '@kb-labs/missing-handler',
        severity: 'error',
        diagnosticCode: 'COMMAND_HANDLER_MISSING',
        remediation: expect.stringContaining('kb marketplace doctor'),
      }));
    });

    // case: S-203.21
    it('lists enabled plugins with invalid command schemas and their discovery code', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'invalid-command-schema', '@kb-labs/invalid-command-schema');
      const source = createMockSource(new Map([['@kb-labs/invalid-command-schema', { dir, version: '1.0.0', integrity }]]));
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: 'platform' }, ['@kb-labs/invalid-command-schema']);
      await fs.writeFile(path.join(dir, 'kb.plugin.json'), JSON.stringify({
        schema: 'kb.plugin/3',
        id: '@kb-labs/invalid-command-schema',
        version: '1.0.0',
        cli: { commands: [{ path: 'invalid run', describe: 'Invalid flags', handler: './h.js', flags: [{ name: 'runId', type: 'string' }] }] },
      }));
      await rehashPluginPin(tmpDir, '@kb-labs/invalid-command-schema', dir);

      const report = await service.doctor({ scope: 'platform' });
      expect(report.ok).toBe(false);
      expect(report.issues).toContainEqual(expect.objectContaining({
        packageId: '@kb-labs/invalid-command-schema',
        severity: 'error',
        diagnosticCode: 'COMMAND_SCHEMA_INVALID',
      }));
    });

    it('reports info about unsigned packages', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'unsigned', '@kb-labs/unsigned');
      const source = createMockSource(
        new Map([['@kb-labs/unsigned', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/unsigned']);

      const report = await service.doctor({ scope: "platform" });
      const info = report.issues.find(i => i.severity === 'info' && i.message.includes('not signed'));
      expect(info).toBeDefined();
    });

    it('returns ok: true with empty lock', async () => {
      const source = createMockSource(new Map());
      const service = makeMarketplaceService({ platformRoot: tmpDir, source });

      const report = await service.doctor({ scope: "platform" });
      expect(report.ok).toBe(true);
    });
  });

  // ── sync ─────────────────────────────────────────────────────────────

  describe('sync', () => {
    it('discovers plugins from glob patterns', async () => {
      await createPluginDir(tmpDir, 'found-plugin', '@kb-labs/found-plugin');
      const source = createMockSource(new Map());

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      const result = await service.sync({ scope: "platform" }, {
        include: ['packages/*'],
      });

      expect(result.added).toHaveLength(1);
      expect(result.added[0]!.id).toBe('@kb-labs/found-plugin');
      expect(result.total).toBe(1);

      // Verify lock file updated
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/found-plugin']).toBeDefined();
    });

    // case: S-179.4
    it('records workspace adapters in the platform adapters lock section', async () => {
      const adapterDir = await createAdapterDir(tmpDir, 'found-adapter', '@kb-labs/found-adapter');
      const service = makeMarketplaceService({ platformRoot: tmpDir, source: createMockSource(new Map()) });

      const result = await service.sync({ scope: 'platform' }, { include: ['packages/*'] });

      expect(result.added).toContainEqual({ id: '@kb-labs/found-adapter', primaryKind: 'adapter', version: '1.0.0' });
      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock?.adapters?.['@kb-labs/found-adapter']).toMatchObject({
        source: 'platform',
        resolvedPath: `./${path.relative(tmpDir, adapterDir)}`,
      });
      expect(lock?.plugins['@kb-labs/found-adapter']).toBeUndefined();
      expect((await service.list({ scope: 'platform' }, { kind: 'adapter' })).map(entry => entry.id))
        .toContain('@kb-labs/found-adapter');
    });

    // case: S-179.31
    it('removes adapter entries from a project lock during sync while retaining plugins', async () => {
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await createPluginDir(projectRoot, 'found-plugin', '@kb-labs/found-plugin');
      await fs.writeFile(path.join(tmpDir, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3', plugins: {}, adapters: { '@kb-labs/platform-adapter': {
          source: 'platform', version: '1.0.0', integrity: 'sha256-platform', resolvedPath: './adapters/platform', enabled: true,
        } },
      }));
      await fs.writeFile(path.join(projectRoot, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3', plugins: { '@kb-labs/found-plugin': {
          link: './packages/found-plugin', source: 'local', enabled: true,
        } }, adapters: { '@kb-labs/found-adapter': {
          source: 'platform', version: '1.0.0', integrity: 'sha256-fixture', resolvedPath: './adapters/found', enabled: true,
        } },
      }));
      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source: createMockSource(new Map()) });

      const result = await service.sync({ scope: 'project', projectRoot }, { include: ['packages/*'] });

      expect(result.total).toBe(1);
      const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      expect(lock?.plugins['@kb-labs/found-plugin']).toBeDefined();
      expect(lock?.adapters).toBeUndefined();
      const platformLock = await readMarketplaceLock(tmpDir, new DiagnosticCollector(), 'platform');
      expect(platformLock?.adapters?.['@kb-labs/platform-adapter']).toBeDefined();
    });

    // case: S-179.36
    it('preserves platform adapter entries when project sync targets the shared platform root', async () => {
      const root = tmpDir;
      await fs.mkdir(path.join(root, '.kb'), { recursive: true });
      await fs.writeFile(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: { '@kb-labs/shared-plugin': { link: './plugins/shared-plugin', enabled: true, source: 'local' } },
        adapters: { '@kb-labs/shared-adapter': {
          source: 'platform', version: '1.0.0', integrity: 'sha256-fixture', resolvedPath: './adapters/shared', enabled: true,
        } },
      }));
      const service = makeMarketplaceService({
        platformRoot: root,
        projectRoot: root,
        source: createMockSource(new Map()),
      });

      const result = await service.sync({ scope: 'project', projectRoot: root }, { include: [] });

      expect(result.total).toBe(2);
      const lock = await readMarketplaceLock(root, new DiagnosticCollector(), 'platform');
      expect(lock?.plugins['@kb-labs/shared-plugin']).toBeDefined();
      expect(lock?.adapters?.['@kb-labs/shared-adapter']).toBeDefined();
    });

    // case: S-179.50
    it('syncs a marked project checkout into its overlay without modifying its platform lock', async () => {
      const platformRoot = path.join(tmpDir, 'platform');
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      await fs.writeFile(path.join(projectRoot, '.kb-platform-launch.json'), JSON.stringify({ launchers: ['cli/bin/dist/bin.js'] }));
      await createPluginDir(projectRoot, 'source-plugin', '@kb-labs/source-plugin');

      const canonicalPlatformLock = JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: { '@kb-labs/platform-adapter': {
          source: 'platform', version: '1.0.0', integrity: 'sha256-platform', resolvedPath: 'node_modules/@kb-labs/platform-adapter', enabled: true,
        } },
      }, null, 2) + '\n';
      await fs.writeFile(path.join(projectRoot, '.kb', 'marketplace.lock'), canonicalPlatformLock);
      const service = makeMarketplaceService({ platformRoot, projectRoot, source: createMockSource(new Map()) });

      const result = await service.sync({ scope: 'project', projectRoot }, { include: ['packages/*'], autoEnable: true });

      expect(result.total).toBe(1);
      expect(await fs.readFile(path.join(projectRoot, '.kb', 'marketplace.lock'), 'utf8')).toBe(canonicalPlatformLock);
      const projectLock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      expect(projectLock?.plugins['@kb-labs/source-plugin']).toBeDefined();
      expect(projectLock?.adapters).toBeUndefined();
      expect((await service.list({ scope: 'project', projectRoot })).map(entry => entry.id)).toContain('@kb-labs/source-plugin');
    });

    it('skips packages already in lock', async () => {
      const { dir, integrity } = await createPluginDir(tmpDir, 'existing', '@kb-labs/existing');
      const source = createMockSource(
        new Map([['@kb-labs/existing', { dir, version: '1.0.0', integrity }]]),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.install({ scope: "platform" }, ['@kb-labs/existing']);

      const result = await service.sync({ scope: "platform" }, { include: ['packages/*'] });
      expect(result.added).toHaveLength(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]!.reason).toContain('already in lock');
    });

    it('marks new entries as disabled by default', async () => {
      await createPluginDir(tmpDir, 'auto-disabled', '@kb-labs/auto-disabled');
      const source = createMockSource(new Map());

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.sync({ scope: "platform" }, { include: ['packages/*'], autoEnable: false });

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/auto-disabled']!.enabled).toBe(false);
    });

    it('auto-enables entries when autoEnable is true', async () => {
      await createPluginDir(tmpDir, 'auto-enabled', '@kb-labs/auto-enabled');
      const source = createMockSource(new Map());

      const service = makeMarketplaceService({ platformRoot: tmpDir, source });
      await service.sync({ scope: "platform" }, { include: ['packages/*'], autoEnable: true });

      const lock = await readMarketplaceLock(tmpDir, new DiagnosticCollector());
      expect(lock!.plugins['@kb-labs/auto-enabled']!.enabled).toBe(true);
    });

    // case: S-003.11
    it('refreshes linked local project plugins on sync and is idempotent on re-run', async () => {
      const projectRoot = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
      await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
      const pluginDir = path.join(projectRoot, 'my-local-plugin');
      await fs.mkdir(path.join(pluginDir, 'dist'), { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: '@acme/local-plugin', version: '0.1.0', kb: { manifest: './dist/manifest.json' } }),
      );
      await fs.writeFile(
        path.join(pluginDir, 'dist', 'manifest.json'),
        JSON.stringify({
          schema: 'kb.plugin/3',
          id: '@acme/local-plugin',
          version: '0.1.0',
          cli: { commands: [{ id: 'hello', handler: './dist/hello.js', describe: 'Initial command' }] },
        }),
      );

      const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, source: createMockSource(new Map()) });
      await service.link({ scope: 'project', projectRoot }, './my-local-plugin');
      await service.disable({ scope: 'project', projectRoot }, '@acme/local-plugin');
      const cacheBefore = JSON.parse(
        await fs.readFile(path.join(projectRoot, '.kb', 'marketplace.manifests.json'), 'utf8'),
      );
      const initialIntegrity = cacheBefore.entries['@acme/local-plugin']?.integrity;
      expect(initialIntegrity).toBeDefined();

      // Update package.json and manifest exports (adding a second entity kind: rest)
      const updatedPkgJson = JSON.stringify({ name: '@acme/local-plugin', version: '0.2.0', kb: { manifest: './dist/manifest.json' } });
      await fs.writeFile(path.join(pluginDir, 'package.json'), updatedPkgJson);
      await fs.writeFile(
        path.join(pluginDir, 'dist', 'manifest.json'),
        JSON.stringify({
          schema: 'kb.plugin/3',
          id: '@acme/local-plugin',
          version: '0.2.0',
          cli: {
            commands: [
              { id: 'hello', handler: './dist/hello.js', describe: 'Initial command' },
              { id: 'ping', handler: './dist/ping.js', describe: 'New command' },
            ],
          },
          rest: { basePath: '/local', routes: [{ method: 'GET', path: '/ping', handler: './dist/route.js' }] },
        }),
      );

      const firstSync = await service.sync({ scope: 'project', projectRoot }, { include: ['my-local-plugin'] });
      expect(firstSync.total).toBe(1);
      expect(firstSync.added).toContainEqual({ id: '@acme/local-plugin', primaryKind: 'plugin', version: '0.2.0' });

      const lockAfter = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
      const updatedEntry = lockAfter!.plugins['@acme/local-plugin']!;
      expect(updatedEntry).toEqual({
        source: 'local',
        link: './my-local-plugin',
        enabled: false,
      });

      const manifestCache = JSON.parse(
        await fs.readFile(path.join(projectRoot, '.kb', 'marketplace.manifests.json'), 'utf8'),
      );
      expect(manifestCache.entries['@acme/local-plugin']?.integrity).toBe(await computePackageIntegrity(pluginDir));
      expect(manifestCache.entries['@acme/local-plugin']?.integrity).not.toBe(initialIntegrity);
      expect(manifestCache.entries['@acme/local-plugin']?.manifest?.version).toBe('0.2.0');
      expect(manifestCache.entries['@acme/local-plugin']?.manifest?.cli?.commands).toHaveLength(2);

      // Re-running sync without further changes must be idempotent
      const secondSync = await service.sync({ scope: 'project', projectRoot }, { include: ['my-local-plugin'] });
      expect(secondSync.total).toBe(1);
      expect(secondSync.added).toHaveLength(0);
      expect(secondSync.skipped).toContainEqual({ id: '@acme/local-plugin', reason: 'already in lock' });

      // Updating only dist/manifest.json (without changing package.json) still refreshes the cached manifest
      await fs.writeFile(
        path.join(pluginDir, 'dist', 'manifest.json'),
        JSON.stringify({
          schema: 'kb.plugin/3',
          id: '@acme/local-plugin',
          version: '0.2.0',
          cli: {
            commands: [
              { id: 'hello', handler: './dist/hello.js', describe: 'Initial command' },
              { id: 'ping', handler: './dist/ping.js', describe: 'New command' },
              { id: 'status', handler: './dist/status.js', describe: 'Third command' },
            ],
          },
          rest: { basePath: '/local', routes: [{ method: 'GET', path: '/ping', handler: './dist/route.js' }] },
        }),
      );
      const thirdSync = await service.sync({ scope: 'project', projectRoot }, { include: ['my-local-plugin'] });
      expect(thirdSync.added).toContainEqual({ id: '@acme/local-plugin', primaryKind: 'plugin', version: '0.2.0' });
      const manifestCacheAfter = JSON.parse(
        await fs.readFile(path.join(projectRoot, '.kb', 'marketplace.manifests.json'), 'utf8'),
      );
      expect(manifestCacheAfter.entries['@acme/local-plugin']?.manifest?.cli?.commands).toHaveLength(3);

      const fourthSync = await service.sync({ scope: 'project', projectRoot }, { include: ['my-local-plugin'] });
      expect(fourthSync.added).toHaveLength(0);
      expect(fourthSync.skipped).toContainEqual({ id: '@acme/local-plugin', reason: 'already in lock' });
    });
  });
});

// ---------------------------------------------------------------------------
// mergeScopedEntries — project wins over platform
// ---------------------------------------------------------------------------

function makeEntry(id: string, version: string): MarketplaceEntryWithId {
  return {
    ...createMarketplaceEntry({
      version,
      resolvedPath: `./node_modules/${id}`,
      source: 'marketplace',
      package: id,
      artifactSha256: 'a'.repeat(64),
      primaryKind: 'plugin',
      provides: ['plugin'],
      integrity: 'sha256-test',
      marketplaceSource: 'registry',
      signatureStatus: 'verified',
    }),
    id,
  };
}

describe('mergeScopedEntries — project wins', () => {
  it('returns platform-only entries unchanged', () => {
    const { entries, diagnostics } = mergeScopedEntries([
      { scope: 'platform', entries: [makeEntry('@kb/a', '1.0.0')] },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).toBe('@kb/a');
    expect(entries[0]!.scope).toBe('platform');
    expect(diagnostics).toHaveLength(0);
  });

  it('returns project-only entries unchanged', () => {
    const { entries, diagnostics } = mergeScopedEntries([
      { scope: 'project', entries: [makeEntry('@kb/b', '2.0.0')] },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.scope).toBe('project');
    expect(diagnostics).toHaveLength(0);
  });

  it('merges non-overlapping entries from both scopes', () => {
    const { entries, diagnostics } = mergeScopedEntries([
      { scope: 'platform', entries: [makeEntry('@kb/platform-only', '1.0.0')] },
      { scope: 'project',  entries: [makeEntry('@kb/project-only',  '2.0.0')] },
    ]);
    expect(entries).toHaveLength(2);
    expect(diagnostics).toHaveLength(0);
  });

  it('project entry wins on collision and emits diagnostic', () => {
    const { entries, diagnostics } = mergeScopedEntries([
      { scope: 'platform', entries: [makeEntry('@kb/shared', '1.0.0')] },
      { scope: 'project',  entries: [makeEntry('@kb/shared', '2.0.0')] },
    ]);

    expect(entries).toHaveLength(1);
    const winner = entries[0]!;
    expect(winner).toMatchObject({ id: '@kb/shared', version: '2.0.0', scope: 'project' });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.code).toBe('MARKETPLACE_SCOPE_COLLISION');
    expect(diagnostics[0]!.message).toContain('project wins');
  });

  it('project wins regardless of input order', () => {
    // Project entries listed before platform
    const { entries: r1 } = mergeScopedEntries([
      { scope: 'project',  entries: [makeEntry('@kb/shared', '2.0.0')] },
      { scope: 'platform', entries: [makeEntry('@kb/shared', '1.0.0')] },
    ]);
    expect(r1[0]).toMatchObject({ version: '2.0.0', scope: 'project' });

    // Platform entries listed before project
    const { entries: r2 } = mergeScopedEntries([
      { scope: 'platform', entries: [makeEntry('@kb/shared', '1.0.0')] },
      { scope: 'project',  entries: [makeEntry('@kb/shared', '2.0.0')] },
    ]);
    expect(r2[0]).toMatchObject({ version: '2.0.0', scope: 'project' });
  });
});

// ---------------------------------------------------------------------------
// Registry signature policy
// ---------------------------------------------------------------------------

describe('MarketplaceService Registry signature policy', () => {
  let tmpDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-sig-policy-'));
    projectRoot = path.join(tmpDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeRegistrySourceForResolved(resolved: ResolvedPackage): { source: MarketplaceSource; installSpy: ReturnType<typeof vi.fn> } {
    const installSpy = vi.fn(async (pkg: ResolvedPackage): Promise<InstalledPackage> => ({
      id: pkg.id,
      version: pkg.version,
      packageRoot: path.join(projectRoot, 'packages', pkg.id.replace(/[^a-z0-9._-]/gi, '_')),
      integrity: pkg.integrity,
      artifactSha256: 'a'.repeat(64),
    }));
    const source: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://registry.example.test',
      verificationKey: marketplaceServiceTestPublicKey,
      resolveIdentity: async () => ({ status: 'found', package: resolved }),
      resolve: async () => resolved,
      install: installSpy,
      remove: async () => undefined,
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
    };
    return { source, installSpy };
  }

  function signResolved(pkg: ResolvedPackage, signatureSubject: string): ResolvedPackage {
    const payload = Buffer.from(JSON.stringify({ integrity: pkg.integrity, pkg: `${signatureSubject}@${pkg.version}` }));
    const signature = crypto.sign(null, payload, marketplaceServiceTestKeys.privateKey).toString('base64');
    return {
      ...pkg,
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: signature,
        signer: 'kb-labs-platform',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: ['integrity'],
      },
    };
  }

  it('rejects unsigned reserved official namespace packages (@kb-labs/*)', async () => {
    const packageId = '@kb-labs/unsigned-official';
    const { dir, integrity } = await createPluginDir(projectRoot, packageId.replace(/[^a-z0-9._-]/gi, '_'), packageId, '1.0.0');
    const resolved: ResolvedPackage = {
      id: packageId,
      canonicalIdentity: packageId,
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      signatureSubject: `kb-labs/${packageId}`,
    };
    const { source, installSpy } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
    expect(installSpy).not.toHaveBeenCalled();
    expect(dir).toBeTruthy();
  });

  it('rejects unsigned packages whose canonicalIdentity targets an official namespace', async () => {
    const packageId = '@vendor/spoofed-official';
    const canonicalIdentity = '@kb-labs/spoofed-official';
    const { integrity } = await createPluginDir(projectRoot, packageId.replace(/[^a-z0-9._-]/gi, '_'), canonicalIdentity, '1.0.0');
    const resolved: ResolvedPackage = {
      id: packageId,
      canonicalIdentity,
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      signatureSubject: `vendor/${packageId}`,
    };
    const { source, installSpy } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    await expect(service.install({ scope: 'project', projectRoot }, [canonicalIdentity]))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
    expect(installSpy).not.toHaveBeenCalled();
  });

  it('installs official namespace packages with a valid Ed25519 signature as verified and trusted', async () => {
    const packageId = '@kb-labs/signed-official';
    const { integrity } = await createPluginDir(projectRoot, packageId.replace(/[^a-z0-9._-]/gi, '_'), packageId, '1.0.0');
    const resolved = signResolved({
      id: packageId,
      canonicalIdentity: packageId,
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
    }, `kb-labs/${packageId}`);
    const { source } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    const result = await service.install({ scope: 'project', projectRoot }, [packageId]);
    expect(result.installed).toHaveLength(1);
    expect(result.installed[0]).toMatchObject({
      id: packageId,
      source: 'registry',
      signatureStatus: 'verified',
    });
    const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lock?.plugins[packageId]).toMatchObject({
      marketplaceSource: 'registry',
      signatureStatus: 'verified',
      trust: 'trusted',
    });
  });

  it('allows unsigned third-party registry packages as unsigned and untrusted', async () => {
    const packageId = '@e2e/unsigned-community-plugin';
    const { integrity } = await createPluginDir(projectRoot, packageId.replace(/[^a-z0-9._-]/gi, '_'), packageId, '1.0.0');
    const resolved: ResolvedPackage = {
      id: packageId,
      canonicalIdentity: packageId,
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      signatureSubject: `e2e-mi-author/${packageId}`,
    };
    const { source } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    const result = await service.install({ scope: 'project', projectRoot }, [packageId]);
    expect(result.installed).toHaveLength(1);
    expect(result.installed[0]).toMatchObject({
      id: packageId,
      source: 'registry',
      signatureStatus: 'unsigned',
    });
    const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lock?.plugins[packageId]).toMatchObject({
      marketplaceSource: 'registry',
      signatureStatus: 'unsigned',
      trust: 'untrusted',
    });
  });

  it('rejects unsigned third-party registry packages with missing integrity', async () => {
    const packageId = '@e2e/no-integrity-plugin';
    const resolved: ResolvedPackage = {
      id: packageId,
      canonicalIdentity: packageId,
      version: '1.0.0',
      integrity: '',
      source: 'marketplace',
      primaryKind: 'plugin',
      signatureSubject: `e2e-mi-author/${packageId}`,
    };
    const { source, installSpy } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_INTEGRITY_MISMATCH' } });
    expect(installSpy).not.toHaveBeenCalled();
  });

  it('rejects third-party registry packages carrying a tampered signature', async () => {
    const packageId = '@e2e/tampered-community-plugin';
    const { integrity } = await createPluginDir(projectRoot, packageId.replace(/[^a-z0-9._-]/gi, '_'), packageId, '1.0.0');
    const resolved: ResolvedPackage = {
      id: packageId,
      canonicalIdentity: packageId,
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      signatureSubject: `e2e-mi-author/${packageId}`,
      signature: {
        algorithm: 'ed25519',
        value: Buffer.from('tampered-signature-bytes').toString('base64'),
        signer: 'attacker',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: ['integrity'],
      },
    };
    const { source, installSpy } = makeRegistrySourceForResolved(resolved);
    const service = makeMarketplaceService({ platformRoot: tmpDir, projectRoot, sources: [source] });

    await expect(service.install({ scope: 'project', projectRoot }, [packageId]))
      .rejects.toMatchObject({ envelope: { code: 'KB_MARKETPLACE_SIGNATURE_INVALID' } });
    expect(installSpy).not.toHaveBeenCalled();
  });

  // case: S-182.8, S-342.11
  it('enriches listed platform adapters with manifest metadata, activeSlots, and redacted configHints', async () => {
    const adapterDir = path.join(tmpDir, 'adapters', 'openai-llm');
    await fs.mkdir(adapterDir, { recursive: true });
    await fs.writeFile(
      path.join(adapterDir, 'package.json'),
      JSON.stringify({
        name: '@kb-labs/adapters-openai',
        version: '1.4.2',
        description: 'Fallback package description',
        author: { name: 'KB Labs' },
        license: 'MIT',
      }),
    );
    await fs.writeFile(
      path.join(adapterDir, 'kb.adapter.json'),
      JSON.stringify({
        schema: 'kb.adapter/1',
        manifestVersion: '1.0.0',
        id: 'openai-llm',
        name: 'OpenAI LLM',
        version: '1.4.2',
        description: 'OpenAI chat and embeddings adapter',
        author: 'KB Labs Team',
        license: 'KBPL-1.1',
        type: 'core',
        implements: ['ILLM', 'IEmbeddings'],
        networkRequired: true,
        capabilities: { streaming: true, batch: true },
        configSchema: {
          apiKey: {
            type: 'string',
            env: 'OPENAI_API_KEY',
            required: true,
            secret: true,
            default: 'super-secret-value-must-not-leak',
            description: 'API key for OpenAI',
          },
          model: {
            type: 'string',
            default: 'gpt-4o-mini',
            description: 'Default model name',
          },
        },
      }),
    );
    await fs.mkdir(path.join(tmpDir, '.kb'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          'openai-llm': {
            source: 'local',
            link: 'adapters/openai-llm',
            enabled: true,
          },
        },
      }),
    );

    const service = new MarketplaceService({
      platformRoot: tmpDir,
      sources: [],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async (id) => (id === 'openai-llm' ? 'llm' : null),
      resolveAdapterSlots: async (id) => (id === 'openai-llm' ? ['llm', 'embeddings'] : []),
    });

    const entries = await service.list({ scope: 'platform' }, { kind: 'adapter' });
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry).toMatchObject({
      id: 'openai-llm',
      version: '1.4.2',
      displayName: 'OpenAI LLM',
      description: 'OpenAI chat and embeddings adapter',
      author: 'KB Labs Team',
      license: 'KBPL-1.1',
      adapterMeta: {
        type: 'core',
        implements: ['ILLM', 'IEmbeddings'],
        capabilities: { streaming: true, batch: true },
        activeSlots: ['llm', 'embeddings'],
        configHints: [
          {
            key: 'apiKey',
            env: 'OPENAI_API_KEY',
            required: true,
            secret: true,
            description: 'API key for OpenAI',
          },
          {
            key: 'model',
            description: 'Default model name',
          },
        ],
      },
    });
    expect(JSON.stringify(entry)).not.toContain('super-secret-value-must-not-leak');
    expect(JSON.stringify(entry)).not.toContain('gpt-4o-mini');
  });

  // case: S-350.4
  it('records package identity for local adapter installs whose manifest id differs from package name', async () => {
    const localAdapterDir = await createAdapterDir(tmpDir, 'custom-adapter', '@vendor/custom-adapter', 'custom-adapter-id');
    const service = new MarketplaceService({
      platformRoot: tmpDir,
      allowLocalPaths: true,
      strategies: new Map([
        ['adapter', {
          kind: 'adapter',
          detect: async () => true,
          extractProvides: async () => ['adapter'],
          resolveId: async () => 'custom-adapter-id',
        }],
      ]),
      sources: [],
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    await service.install({ scope: 'platform' }, [localAdapterDir]);
    const lock = await readMarketplaceLock(tmpDir);
    expect(lock?.adapters?.['custom-adapter-id']).toMatchObject({
      package: '@vendor/custom-adapter',
      source: 'local',
    });
  });
});
