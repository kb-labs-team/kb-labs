import { afterEach, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DiagnosticCollector,
  addToMarketplaceLock,
  createMarketplaceEntry,
  readMarketplaceLock,
} from '@kb-labs/core-discovery';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  ABSENT_PIN_REVISION,
  computeMarketplacePinRevision,
  type InstalledPackage,
  type MarketplaceRegistryCatalog,
  type MarketplaceSource,
  type RegistryCatalogPackage,
  type ResolvedPackage,
} from '@kb-labs/marketplace-contracts';
import {
  MarketplaceConflictError,
  MarketplaceService,
  MarketplaceVersionError,
} from '../marketplace-service.js';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

async function createPluginFiles(dir: string, id: string, version: string, extra?: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: id,
      version,
      type: 'module',
      kb: { manifest: './dist/manifest.json' },
    }, null, 2),
  );
  await fs.writeFile(
    path.join(dir, 'dist', 'manifest.json'),
    JSON.stringify({
      schema: 'kb.plugin/3',
      id,
      version,
      display: { name: id, description: `Demo ${version}` },
      cli: { commands: [] },
      ...extra,
    }, null, 2),
  );
}

function makeSignedRelease(
  id: string,
  version: string,
  payloadSeed: string,
  opts?: { unsigned?: boolean; yanked?: boolean },
): { resolved: ResolvedPackage; sha256: string; integrity: string } {
  const bytes = Buffer.from(payloadSeed, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
  const [rawHandle, name] = id.startsWith('@') ? id.slice(1).split('/') : ['alice', id];
  const signatureSubject = `${rawHandle}/${name}`;
  const resolved: ResolvedPackage = {
    id,
    canonicalIdentity: id,
    version,
    integrity,
    primaryKind: 'plugin',
    source: 'marketplace',
    ...(opts?.yanked ? { yanked: true } : {}),
    ...(opts?.unsigned ? {} : {
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: sign(
          null,
          Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })),
          keys.privateKey,
        ).toString('base64'),
        signer: 'test-signer',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: [],
      },
    }),
  };
  return { resolved, sha256, integrity };
}

function createRealRegistryHarness(
  releases: Map<string, { resolved: ResolvedPackage; sha256: string; integrity: string; extraManifest?: Record<string, unknown> }>,
  options?: {
    catalogYanked?: Set<string>;
    throwOnInstall?: Error;
    throwOnResolve?: Map<string, Error>;
  },
): {
  source: MarketplaceSource;
  catalog: MarketplaceRegistryCatalog;
  getInstallCount: () => number;
} {
  let installCount = 0;
  const source: MarketplaceSource = {
    kind: 'registry',
    registrySourceUrl: 'https://hub.example.test',
    sourceUrl: 'https://hub.example.test',
    verificationKey: publicKey,
    resolveIdentity: async (spec: string) => {
      const injectedErr = options?.throwOnResolve?.get(spec);
      if (injectedErr) { throw injectedErr; }
      const release = releases.get(spec);
      if (!release) { return { status: 'not-found-unowned' }; }
      return { status: 'found', package: release.resolved };
    },
    resolve: async (spec: string) => {
      const release = releases.get(spec);
      if (!release) { throw Object.assign(new Error(`Missing ${spec}`), { code: 'PACKAGE_NOT_FOUND' }); }
      return release.resolved;
    },
    install: async (pkg: ResolvedPackage, installRoot: string): Promise<InstalledPackage> => {
      installCount += 1;
      if (options?.throwOnInstall) { throw options.throwOnInstall; }
      const release = releases.get(`${pkg.id}@${pkg.version}`);
      const pkgDir = path.join(installRoot, 'node_modules', pkg.id);
      await createPluginFiles(pkgDir, pkg.id, pkg.version, release?.extraManifest);
      return {
        id: pkg.id,
        version: pkg.version,
        packageRoot: pkgDir,
        integrity: pkg.integrity!,
        artifactSha256: release!.sha256,
      };
    },
    commitInstall: async () => undefined,
    rollbackInstall: async () => undefined,
    remove: async (packageId: string, root: string) => {
      await fs.rm(path.join(root, 'node_modules', packageId), { recursive: true, force: true });
    },
  };

  const catalog: MarketplaceRegistryCatalog = {
    registryUrl: 'https://hub.example.test',
    listPackages: async () => [],
    getPackage: async (handle: string, name: string): Promise<RegistryCatalogPackage | null> => {
      const id = `@${handle}/${name}`;
      const versions = [...releases.entries()]
        .filter(([spec]) => spec.startsWith(`${id}@`))
        .map(([, rel]) => ({
          version: rel.resolved.version,
          publishedAt: new Date(0).toISOString(),
          integrity: rel.integrity,
          primaryKind: 'plugin' as const,
          yanked: options?.catalogYanked?.has(`${id}@${rel.resolved.version}`) ?? false,
        }));
      if (versions.length === 0) { return null; }
      return {
        handle,
        authorHandle: handle,
        name,
        primaryKind: 'plugin',
        meta: { name, identity: id, version: versions[0]!.version },
        versions,
      };
    },
  };

  return { source, catalog, getInstallCount: () => installCount };
}

describe('U6 — Registry cutover transactional state matrix (P0.6, P0.7)', () => {
  const roots: string[] = [];

  afterEach(async () => {
    while (roots.length > 0) {
      await fs.rm(roots.pop()!, { recursive: true, force: true });
    }
  });

  async function makeProject(): Promise<{ platformRoot: string; projectRoot: string }> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-u6-cutover-'));
    roots.push(base);
    const platformRoot = path.join(base, 'platform');
    const projectRoot = path.join(base, 'project');
    await fs.mkdir(path.join(platformRoot, '.kb'), { recursive: true });
    await fs.mkdir(path.join(projectRoot, '.kb'), { recursive: true });
    await fs.writeFile(path.join(projectRoot, '.kb', 'kb.config.json'), JSON.stringify({ schema: 'kb.config/1' }));
    return { platformRoot, projectRoot };
  }

  // case: S-478.4
  it('installs absent exact version, upgrades, blocks downgrade without flag, and permits downgrade with allowDowngrade', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const v1 = makeSignedRelease(id, '1.0.0', 'tarball-v1', { unsigned: true });
    const v2 = makeSignedRelease(id, '1.2.0', 'tarball-v2', { unsigned: true });
    const releases = new Map([
      [`${id}@1.0.0`, v1],
      [`${id}@1.2.0`, v2],
    ]);
    const harness = createRealRegistryHarness(releases);
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const ctx = { scope: 'project' as const, projectRoot };

    // 1. Absent -> exact install
    const installedV1 = await service.installRegistryPackage(ctx, {
      spec: `${id}@1.0.0`,
      expectedPinRevision: ABSENT_PIN_REVISION,
    });
    expect(installedV1.installed[0]).toMatchObject({
      id,
      version: '1.0.0',
      source: 'registry',
      signatureStatus: 'unsigned',
    });
    const pinV1 = installedV1.installed[0]!.pinRevision!;
    expect(pinV1).toMatch(/^[a-f0-9]{64}$/);

    // 2. Older -> newer upgrade
    const installedV2 = await service.installRegistryPackage(ctx, {
      spec: `${id}@1.2.0`,
      expectedPinRevision: pinV1,
    });
    expect(installedV2.installed[0]).toMatchObject({ id, version: '1.2.0' });
    const pinV2 = installedV2.installed[0]!.pinRevision!;
    expect(pinV2).not.toBe(pinV1);

    // 3. Newer -> older without allowDowngrade fails closed
    await expect(service.installRegistryPackage(ctx, { spec: `${id}@1.0.0` }))
      .rejects.toSatisfy((err: unknown) => err instanceof MarketplaceVersionError && err.code === 'DOWNGRADE_NOT_ALLOWED' && err.hint.includes('--allow-downgrade'));

    // 4. Newer -> older with allowDowngrade succeeds
    const downgraded = await service.installRegistryPackage(ctx, {
      spec: `${id}@1.0.0`,
      allowDowngrade: true,
      expectedPinRevision: pinV2,
    });
    expect(downgraded.installed[0]).toMatchObject({ id, version: '1.0.0' });
  });

  // case: S-478.4
  it('treats same version + same integrity as idempotent and rejects same version + different integrity even with both flags true', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const v1 = makeSignedRelease(id, '1.0.0', 'bytes-original', { unsigned: true });
    const releases = new Map([[`${id}@1.0.0`, v1]]);
    const harness = createRealRegistryHarness(releases);
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const ctx = { scope: 'project' as const, projectRoot };

    await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
    const lockBefore = await fs.readFile(lockPath, 'utf8');
    const installsBefore = harness.getInstallCount();

    // Idempotent reinstall
    const again = await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    expect(again.installed[0]).toMatchObject({ id, version: '1.0.0', source: 'registry' });
    expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBefore);
    expect(harness.getInstallCount()).toBe(installsBefore);

    // Same version, different integrity -> INTEGRITY_MISMATCH even when both flags are true
    const tampered = makeSignedRelease(id, '1.0.0', 'bytes-tampered', { unsigned: true });
    releases.set(`${id}@1.0.0`, tampered);
    await expect(service.installRegistryPackage(ctx, {
      spec: `${id}@1.0.0`,
      allowDowngrade: true,
      replaceLink: true,
    })).rejects.toMatchObject({ code: 'INTEGRITY_MISMATCH' });
    expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBefore);
  });

  // case: S-478.4
  it('requires replaceLink for local links, preserves source dir and enabled:false, and leaves link operational on staging errors', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const localSrc = path.join(projectRoot, 'local-demo');
    await createPluginFiles(localSrc, id, '1.0.0');
    await fs.writeFile(path.join(localSrc, 'sentinel.txt'), 'keep-me');
    const localIntegrity = `sha256-${createHash('sha256').update('local-demo').digest('base64')}`;
    await addToMarketplaceLock(projectRoot, id, createMarketplaceEntry({
      source: 'local',
      resolvedPath: './local-demo',
      version: '1.0.0',
      integrity: localIntegrity,
      enabled: false,
      primaryKind: 'plugin',
      provides: ['plugin'],
    }), 'project');

    const localPin = computeMarketplacePinRevision({
      source: 'local',
      id,
      version: '',
      link: './local-demo',
    });

    const v1 = makeSignedRelease(id, '1.1.0', 'tarball-v1.1', { unsigned: true });
    const releases = new Map([[`${id}@1.1.0`, v1]]);

    // Without replaceLink -> 409 KB_CONFLICT
    const okHarness = createRealRegistryHarness(releases);
    const service = new MarketplaceService({
      platformRoot,
      sources: [okHarness.source],
      registryCatalog: okHarness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const ctx = { scope: 'project' as const, projectRoot };
    await expect(service.installRegistryPackage(ctx, `${id}@1.1.0`))
      .rejects.toSatisfy((err: unknown) => err instanceof MarketplaceConflictError && err.code === 'KB_CONFLICT' && err.hint.includes('--replace-link'));

    // Staging failure -> local link stays intact
    const failHarness = createRealRegistryHarness(releases, { throwOnInstall: new Error('disk full during staging') });
    const failService = new MarketplaceService({
      platformRoot,
      sources: [failHarness.source],
      registryCatalog: failHarness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    await expect(failService.installRegistryPackage(ctx, {
      spec: `${id}@1.1.0`,
      replaceLink: true,
      expectedPinRevision: localPin,
    })).rejects.toThrow('disk full during staging');
    const lockAfterFail = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lockAfterFail?.plugins[id]).toMatchObject({ source: 'local', link: './local-demo', enabled: false });

    // With replaceLink: true -> atomic commit, source dir untouched, enabled:false preserved
    const replaced = await service.installRegistryPackage(ctx, {
      spec: `${id}@1.1.0`,
      replaceLink: true,
      expectedPinRevision: localPin,
    });
    expect(replaced.installed[0]).toMatchObject({ id, version: '1.1.0', source: 'registry' });
    const lockAfter = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(lockAfter?.plugins[id]).toMatchObject({
      source: 'marketplace',
      marketplaceSource: 'registry',
      version: '1.1.0',
      enabled: false,
    });
    expect(await fs.readFile(path.join(localSrc, 'sentinel.txt'), 'utf8')).toBe('keep-me');
  });

  // case: S-478.4
  it('blocks yanked versions even with replaceLink:true and allowDowngrade:true', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const v1 = makeSignedRelease(id, '1.0.0', 'yanked-bytes', { unsigned: true });
    const releases = new Map([[`${id}@1.0.0`, v1]]);
    const harness = createRealRegistryHarness(releases, { catalogYanked: new Set([`${id}@1.0.0`]) });
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    await expect(service.installRegistryPackage(
      { scope: 'project', projectRoot },
      { spec: `${id}@1.0.0`, replaceLink: true, allowDowngrade: true },
    )).rejects.toMatchObject({ code: 'VERSION_YANKED' });
  });

  // case: S-478.4
  it('detects stale expectedPinRevision (including same-version source swap) and allows only one concurrent replaceLink', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const localSrc = path.join(projectRoot, 'local-demo');
    await createPluginFiles(localSrc, id, '1.0.0');
    const localIntegrity = `sha256-${createHash('sha256').update('local-demo').digest('base64')}`;
    await addToMarketplaceLock(projectRoot, id, createMarketplaceEntry({
      source: 'local',
      resolvedPath: './local-demo',
      version: '1.0.0',
      integrity: localIntegrity,
      enabled: true,
      primaryKind: 'plugin',
      provides: ['plugin'],
    }), 'project');
    const localPin = computeMarketplacePinRevision({
      source: 'local',
      id,
      version: '',
      link: './local-demo',
    });
    const wrongSourcePin = computeMarketplacePinRevision({
      source: 'marketplace',
      id,
      version: '1.0.0',
      integrity: 'sha256-different',
    });

    const v1 = makeSignedRelease(id, '1.0.0', 'registry-v1', { unsigned: true });
    const releases = new Map([[`${id}@1.0.0`, v1]]);
    const harness = createRealRegistryHarness(releases);
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const ctx = { scope: 'project' as const, projectRoot };

    // Same version, different source -> 409 KB_CONFLICT
    await expect(service.installRegistryPackage(ctx, {
      spec: `${id}@1.0.0`,
      replaceLink: true,
      expectedPinRevision: wrongSourcePin,
    })).rejects.toMatchObject({ code: 'KB_CONFLICT' });

    // Two concurrent replaceLink calls with identical expectedPinRevision -> 1 succeeds, 1 gets KB_CONFLICT
    const results = await Promise.allSettled([
      service.installRegistryPackage(ctx, { spec: `${id}@1.0.0`, replaceLink: true, expectedPinRevision: localPin }),
      service.installRegistryPackage(ctx, { spec: `${id}@1.0.0`, replaceLink: true, expectedPinRevision: localPin }),
    ]);
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(MarketplaceConflictError);
  });

  // case: S-478.6
  it('cleans up staging dir and preserves original lock/enabled/artifacts when preCommitGuard rejects', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const localSrc = path.join(projectRoot, 'local-demo');
    await createPluginFiles(localSrc, id, '1.0.0');
    const localIntegrity = `sha256-${createHash('sha256').update('local-demo').digest('base64')}`;
    await addToMarketplaceLock(projectRoot, id, createMarketplaceEntry({
      source: 'local',
      resolvedPath: './local-demo',
      version: '1.0.0',
      integrity: localIntegrity,
      enabled: false,
      primaryKind: 'plugin',
      provides: ['plugin'],
    }), 'project');
    const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
    const lockBefore = await fs.readFile(lockPath, 'utf8');

    const v2 = makeSignedRelease(id, '2.0.0', 'provider-v2', { unsigned: true });
    const releases = new Map([[`${id}@2.0.0`, v2]]);
    const harness = createRealRegistryHarness(releases);
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });

    await expect(service.installRegistryPackage(
      { scope: 'project', projectRoot },
      { spec: `${id}@2.0.0`, replaceLink: true },
      {
        preCommitGuard: async (guardCtx) => {
          expect(guardCtx.existingEntry?.source).toBe('local');
          expect(guardCtx.stagedPackageRoot).toBeTruthy();
          // During preCommitGuard, the lock must NOT have been mutated yet.
          expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBefore);
          throw new Error('owner reauthentication required');
        },
      },
    )).rejects.toThrow('owner reauthentication required');

    expect(await fs.readFile(lockPath, 'utf8')).toBe(lockBefore);
    const stagingDir = path.join(projectRoot, '.kb', 'registry-packages', encodeURIComponent(id));
    const remaining = await fs.readdir(stagingDir).catch(() => [] as string[]);
    expect(remaining).toHaveLength(0);
  });

  // case: S-478.4
  it('round-trips pinRevision from list() for a real local link and enforces local-link KB_CONFLICT on ordinary install()', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const localSrc = path.join(projectRoot, 'local-demo');
    await createPluginFiles(localSrc, id, '1.0.0');
    const v1 = makeSignedRelease(id, '1.1.0', 'tarball-v1.1', { unsigned: true });
    const harness = createRealRegistryHarness(new Map([[`${id}@1.1.0`, v1]]));
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
      allowLocalPaths: true,
    });
    const ctx = { scope: 'project' as const, projectRoot };

    await service.link(ctx, './local-demo');
    const listed = await service.list(ctx);
    const entry = listed.find(e => e.id === id);
    expect(entry?.pinRevision).toMatch(/^[a-f0-9]{64}$/);

    // Ordinary install() over active local link must fail closed with KB_CONFLICT.
    await expect(service.install(ctx, [`${id}@1.1.0`]))
      .rejects.toSatisfy((err: unknown) => err instanceof MarketplaceConflictError && err.code === 'KB_CONFLICT');

    // Passing the exact pinRevision returned by list() succeeds cleanly!
    const replaced = await service.installRegistryPackage(ctx, {
      spec: `${id}@1.1.0`,
      replaceLink: true,
      expectedPinRevision: entry!.pinRevision,
    });
    expect(replaced.installed[0]).toMatchObject({ id, version: '1.1.0', source: 'registry' });
  });

  // case: S-478.4
  it('includes Registry provenance in pinRevision, reconciles legacy aliases, rejects adapters/ambiguity, repairs missing idempotent dir, and cleans up on uninstall', async () => {
    const { platformRoot, projectRoot } = await makeProject();
    const id = '@alice/demo';
    const v1 = makeSignedRelease(id, '1.0.0', 'v1-bytes', { unsigned: true });
    const v2 = makeSignedRelease(id, '2.0.0', 'v2-bytes', { unsigned: true });
    const harness = createRealRegistryHarness(new Map([
      [`${id}@1.0.0`, v1],
      [`${id}@2.0.0`, v2],
    ]));
    const service = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const ctx = { scope: 'project' as const, projectRoot };

    const inst1 = await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    const pin1 = inst1.installed[0]!.pinRevision!;

    // Same version/integrity with different registry URL provenance -> 409 KB_CONFLICT.
    const differentUrlPin = computeMarketplacePinRevision({
      source: 'marketplace',
      id,
      version: '1.0.0',
      integrity: v1.integrity,
      marketplaceSource: 'registry',
      marketplaceSourceUrl: 'https://other-hub.example.test',
    });
    expect(differentUrlPin).not.toBe(pin1);
    await expect(service.installRegistryPackage(ctx, {
      spec: `${id}@2.0.0`,
      expectedPinRevision: differentUrlPin,
    })).rejects.toMatchObject({ code: 'KB_CONFLICT' });

    // P1-03: Delete installed directory -> idempotent retry must repair it instead of returning stale no-op.
    const installsBeforeRepair = harness.getInstallCount();
    await fs.rm(inst1.installed[0]!.packageRoot, { recursive: true, force: true });
    const repaired = await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    expect(harness.getInstallCount()).toBe(installsBeforeRepair + 1);
    await expect(fs.access(path.join(repaired.installed[0]!.packageRoot, 'dist', 'manifest.json'))).resolves.toBeUndefined();

    // P2-01: Upgrade then uninstall removes all versioned directories under .kb/registry-packages/.
    await service.installRegistryPackage(ctx, `${id}@2.0.0`);
    await service.uninstall(ctx, [id]);
    const pkgBaseDir = path.join(projectRoot, '.kb', 'registry-packages', encodeURIComponent(id));
    await expect(fs.access(pkgBaseDir)).rejects.toThrow();

    // P1-02: Single legacy alias is reconciled atomically leaving only canonical key.
    const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
    await fs.writeFile(lockPath, JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        'legacy-alias': {
          version: '1.0.0',
          integrity: v1.integrity,
          artifactSha256: v1.sha256,
          package: id,
          enabled: false,
          source: 'marketplace',
          marketplaceSource: 'registry',
          marketplaceSourceUrl: 'https://hub.example.test',
          marketplaceSourceChannel: 'catalog',
          signatureStatus: 'unsigned',
          trust: 'untrusted',
        },
      },
    }, null, 2));
    await service.installRegistryPackage(ctx, `${id}@2.0.0`);
    const reconciledLock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(Object.keys(reconciledLock?.plugins ?? {})).toEqual([id]);
    expect(reconciledLock?.plugins[id]?.enabled).toBe(false);

    // P1-02: Ambiguous duplicate matches reject with KB_CONFLICT on BOTH installRegistryPackage() and ordinary install().
    await fs.writeFile(lockPath, JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        'alias-a': {
          version: '1.0.0', integrity: v1.integrity, artifactSha256: v1.sha256, package: id,
          enabled: true, source: 'marketplace', marketplaceSource: 'registry',
          marketplaceSourceUrl: 'https://hub.example.test', marketplaceSourceChannel: 'catalog',
          signatureStatus: 'unsigned', trust: 'untrusted',
        },
        'alias-b': {
          version: '1.0.0', integrity: v1.integrity, artifactSha256: v1.sha256, package: id,
          enabled: true, source: 'marketplace', marketplaceSource: 'registry',
          marketplaceSourceUrl: 'https://hub.example.test', marketplaceSourceChannel: 'catalog',
          signatureStatus: 'unsigned', trust: 'untrusted',
        },
      },
    }, null, 2));
    await expect(service.installRegistryPackage(ctx, `${id}@2.0.0`))
      .rejects.toMatchObject({ code: 'KB_CONFLICT', reason: 'ambiguous_identity' });
    await expect(service.install(ctx, [`${id}@2.0.0`]))
      .rejects.toMatchObject({ code: 'KB_CONFLICT', reason: 'ambiguous_identity' });

    // P1-02: Operational same-version legacy alias MUST be reconciled to canonical key (not early-returned).
    await fs.writeFile(lockPath, JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {
        'legacy-alias': {
          version: '1.0.0',
          integrity: v1.integrity,
          artifactSha256: v1.sha256,
          package: id,
          enabled: false,
          source: 'marketplace',
          marketplaceSource: 'registry',
          marketplaceSourceUrl: 'https://hub.example.test',
          marketplaceSourceChannel: 'catalog',
          signatureStatus: 'unsigned',
          trust: 'untrusted',
        },
      },
    }, null, 2));
    await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    const sameVerReconciled = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
    expect(Object.keys(sameVerReconciled?.plugins ?? {})).toEqual([id]);
    expect(sameVerReconciled?.plugins[id]?.enabled).toBe(false);

    // P1-03: Tampered treeIntegrity on disk forces repair instead of stale idempotent no-op.
    const activeEntry = sameVerReconciled!.plugins[id]!;
    const activeDir = path.resolve(projectRoot, (activeEntry as { resolvedPath?: string }).resolvedPath!);
    const installsBeforeTamper = harness.getInstallCount();
    await fs.writeFile(path.join(activeDir, 'tampered.txt'), 'corrupted');
    await service.installRegistryPackage(ctx, `${id}@1.0.0`);
    expect(harness.getInstallCount()).toBe(installsBeforeTamper + 1);

    // P0-02: Corrupted/empty stale lease file older than grace period is reclaimed automatically.
    const guardPath = path.join(projectRoot, '.kb', 'marketplace.project.lock.guard');
    await fs.mkdir(path.dirname(guardPath), { recursive: true });
    await fs.writeFile(guardPath, '');
    const past = new Date(Date.now() - 20_000);
    await fs.utimes(guardPath, past, past);
    await service.installRegistryPackage(ctx, `${id}@2.0.0`);
    expect((await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project'))?.plugins[id]?.version).toBe('2.0.0');

    // P0-02: Competing concurrent recovery across two separate service instances over a dead primary lock
    // + abandoned .reclaim.g0 advances generation safely and never overlaps critical sections.
    const deadToken = 'dead-primary-token';
    const deadPid = 999999;
    const deadKey = createHash('sha256').update(`${deadToken}:${deadPid}`).digest('hex').slice(0, 16);
    await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: deadToken, pid: deadPid }));
    const deadReclaimG0 = `${guardPath}.reclaim.${deadKey}.g0`;
    await fs.writeFile(deadReclaimG0, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: 'dead-reclaim-token', pid: deadPid }));
    let inCritical = 0;
    let maxConcurrent = 0;
    const svcA = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const svcB = new MarketplaceService({
      platformRoot,
      sources: [harness.source],
      registryCatalog: harness.catalog,
      logger: new NoOpLogger(),
      resolveSelectedAdapterSlot: async () => null,
    });
    const trackGuard = async () => {
      inCritical += 1;
      maxConcurrent = Math.max(maxConcurrent, inCritical);
      await new Promise<void>(resolve => {
        setTimeout(resolve, 25);
      });
      inCritical -= 1;
    };
    const [ra, rb] = await Promise.all([
      svcA.installRegistryPackage(ctx, { spec: `${id}@2.0.0` }, { preCommitGuard: trackGuard }),
      svcB.installRegistryPackage(ctx, { spec: `${id}@2.0.0` }, { preCommitGuard: trackGuard }),
    ]);
    expect(ra.installed[0]?.version).toBe('2.0.0');
    expect(rb.installed[0]?.version).toBe('2.0.0');
    expect(maxConcurrent).toBe(1);
    const guardEntries = await fs.readdir(path.dirname(guardPath));
    expect(guardEntries.filter(f => f.startsWith('marketplace.project.lock.guard.reclaim.'))).toHaveLength(0);

    // P0-02: Unreadable (EACCES) guard file older than grace period MUST fail closed (never evicted).
    if (process.getuid?.() !== 0) {
      await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: 'live-secret', pid: process.pid }));
      await fs.chmod(guardPath, 0o000);
      await fs.utimes(guardPath, past, past).catch(() => undefined);
      const restoreMode = () => fs.chmod(guardPath, 0o600).catch(() => undefined);
      let pendingUnreadable1: Promise<unknown> | undefined;
      try {
        await expect(
          new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => resolve(), 250);
            pendingUnreadable1 = svcA.installRegistryPackage(ctx, `${id}@2.0.0`);
            pendingUnreadable1
              .then(() => { clearTimeout(t); reject(new Error('unreadable guard was erroneously evicted')); })
              .catch(() => { clearTimeout(t); resolve(); });
          }),
        ).resolves.toBeUndefined();
      } finally {
        await restoreMode();
        await fs.unlink(guardPath).catch(() => undefined);
        await pendingUnreadable1?.catch(() => undefined);
      }

      // P0-02.1: If the primary guard cannot be positively verified as gone/replaced,
      // an abandoned reclaim generation MUST NOT be swept.
      const keepToken = 'still-present-dead';
      const keepKey = createHash('sha256').update(`${keepToken}:${deadPid}`).digest('hex').slice(0, 16);
      await fs.writeFile(guardPath, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: keepToken, pid: deadPid }));
      const keepG0 = `${guardPath}.reclaim.${keepKey}.g0`;
      await fs.writeFile(keepG0, JSON.stringify({ schema: 'kb.marketplace.mutation-lock/v1', token: 'g0-dead', pid: deadPid }));
      await fs.chmod(guardPath, 0o000);
      let pendingUnreadable2: Promise<unknown> | undefined;
      try {
        await expect(
          new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => resolve(), 200);
            pendingUnreadable2 = svcA.installRegistryPackage(ctx, `${id}@2.0.0`);
            pendingUnreadable2
              .then(() => { clearTimeout(t); reject(new Error('unreadable guard must block reclaim and sweep')); })
              .catch(() => { clearTimeout(t); resolve(); });
          }),
        ).resolves.toBeUndefined();
        await expect(fs.access(keepG0)).resolves.toBeUndefined();
      } finally {
        await restoreMode();
        await fs.unlink(keepG0).catch(() => undefined);
        await fs.unlink(guardPath).catch(() => undefined);
        await pendingUnreadable2?.catch(() => undefined);
      }
    }

    // P1-02: Adapter entry match rejects with KB_CONFLICT (at platform scope, where adapters are valid).
    const platformLockPath = path.join(platformRoot, '.kb', 'marketplace.lock');
    await fs.writeFile(platformLockPath, JSON.stringify({
      schema: 'kb.marketplace/3',
      plugins: {},
      adapters: {
        [id]: {
          version: '1.0.0', integrity: v1.integrity, artifactSha256: v1.sha256, package: id,
          resolvedPath: './adapter', enabled: true, source: 'marketplace', marketplaceSource: 'registry',
          marketplaceSourceUrl: 'https://hub.example.test', marketplaceSourceChannel: 'catalog',
          signatureStatus: 'unsigned', trust: 'untrusted',
        },
      },
    }, null, 2));
    await expect(service.installRegistryPackage({ scope: 'platform' }, `${id}@2.0.0`))
      .rejects.toMatchObject({ code: 'KB_CONFLICT', reason: 'adapter_replace_unsupported' });
  });
});
