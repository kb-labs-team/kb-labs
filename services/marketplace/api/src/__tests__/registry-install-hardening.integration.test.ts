import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import {
  computeMarketplacePinRevision,
  type InstalledPackage,
  type MarketplaceRegistryCatalog,
  type MarketplaceSource,
  type RegistryCatalogPackage,
  type ResolvedPackage,
} from '@kb-labs/marketplace-contracts';
import { MarketplaceService } from '@kb-labs/marketplace-core';
import { createServer } from '../server.js';

async function readLockJson(root: string): Promise<{ plugins: Record<string, Record<string, unknown>> } | null> {
  try {
    const raw = await fs.readFile(path.join(root, '.kb', 'marketplace.lock'), 'utf8');
    return JSON.parse(raw) as { plugins: Record<string, Record<string, unknown>> };
  } catch {
    return null;
  }
}

async function writeLocalLinkLock(root: string, id: string, link: string, enabled: boolean): Promise<void> {
  await fs.mkdir(path.join(root, '.kb'), { recursive: true });
  await fs.writeFile(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
    schema: 'kb.marketplace/3',
    plugins: {
      [id]: {
        link,
        enabled,
        source: 'local',
      },
    },
  }, null, 2));
}

const internalSecret = 'marketplace-hardening-test-secret';
const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

async function createPluginDir(dir: string, id: string, version: string, providesAuth = false): Promise<void> {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    version,
    type: 'module',
    kb: { manifest: './dist/manifest.json' },
    ...(providesAuth ? { kbLabs: { adapterManifest: { implements: ['authProvider'] } } } : {}),
  }));
  await fs.writeFile(path.join(dir, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.plugin/3',
    id,
    version,
    display: { name: id, description: `Plugin ${version}` },
    cli: { commands: [] },
  }));
}

function signedRelease(id: string, version: string, seed: string): { resolved: ResolvedPackage; sha256: string; integrity: string } {
  const bytes = Buffer.from(seed, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
  const [handle, name] = id.slice(1).split('/');
  const signatureSubject = `${handle}/${name}`;
  return {
    sha256,
    integrity,
    resolved: {
      id,
      canonicalIdentity: id,
      version,
      integrity,
      primaryKind: 'plugin',
      source: 'marketplace',
      signatureSubject,
      signature: {
        algorithm: 'ed25519',
        value: sign(null, Buffer.from(JSON.stringify({ integrity, pkg: `${signatureSubject}@${version}` })), keys.privateKey).toString('base64'),
        signer: 'hub',
        signedAt: new Date(0).toISOString(),
        verifiedChecks: [],
      },
    },
  };
}

function headers(permissions: string[], opts?: { ownerReauthenticated?: boolean }): Record<string, string> {
  return forwardedIdentityHeaders({
    type: 'user',
    userId: 'user-1',
    namespaceId: 'tenant-1',
    tier: 'pro',
    permissions,
    ...(opts?.ownerReauthenticated ? { assurance: 'owner-reauthenticated' as const } : {}),
  }, internalSecret);
}

describe('POST /api/v1/marketplace/packages/registry/install hardening (P0.6, P0.7)', () => {
  let root: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  let previousSecret: string | undefined;
  let releases: Map<string, { resolved: ResolvedPackage; sha256: string; integrity: string; providesAuth?: boolean }>;
  let yankedSpecs: Set<string>;

  beforeEach(async () => {
    previousSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = internalSecret;
    root = await fs.mkdtemp(path.join(tmpdir(), 'kb-registry-install-hardening-'));
    await fs.mkdir(path.join(root, '.kb'), { recursive: true });
    await fs.writeFile(path.join(root, '.kb', 'kb.config.json'), JSON.stringify({ schema: 'kb.config/1' }));
    releases = new Map();
    yankedSpecs = new Set();

    const source: MarketplaceSource = {
      kind: 'registry',
      registrySourceUrl: 'https://hub.example.test',
      sourceUrl: 'https://hub.example.test',
      verificationKey: publicKey,
      resolveIdentity: async (spec: string) => {
        const rel = releases.get(spec);
        return rel ? { status: 'found', package: rel.resolved } : { status: 'not-found-unowned' };
      },
      resolve: async (spec: string) => releases.get(spec)!.resolved,
      install: async (pkg: ResolvedPackage, installRoot: string): Promise<InstalledPackage> => {
        const rel = releases.get(`${pkg.id}@${pkg.version}`)!;
        const pkgDir = path.join(installRoot, 'node_modules', pkg.id);
        await createPluginDir(pkgDir, pkg.id, pkg.version, rel.providesAuth);
        return {
          id: pkg.id,
          version: pkg.version,
          packageRoot: pkgDir,
          integrity: pkg.integrity!,
          artifactSha256: rel.sha256,
        };
      },
      commitInstall: async () => undefined,
      rollbackInstall: async () => undefined,
      remove: async () => undefined,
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
            yanked: yankedSpecs.has(`${id}@${rel.resolved.version}`),
            meta: { name, identity: id, version: rel.resolved.version, permissions: [] },
          }));
        if (versions.length === 0) { return null; }
        return {
          handle,
          authorHandle: handle,
          name,
          primaryKind: 'plugin',
          meta: { name, identity: id, version: versions[0]!.version, permissions: [] },
          versions,
        };
      },
    };

    const baseLogger = new NoOpLogger();
    const service = new MarketplaceService({
      platformRoot: root,
      sources: [source],
      registryCatalog: catalog,
      logger: baseLogger,
      resolveSelectedAdapterSlot: async () => null,
    });
    server = await createServer({
      service,
      logger: createContextLogger(baseLogger, {
        applicationId: 'marketplace-api-test',
        serviceId: 'marketplace',
        instanceId: 'test',
        layer: 'service',
      }),
    });
  });

  afterEach(async () => {
    if (previousSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = previousSecret;
    }
    await server?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  // case: S-478.6
  it('enforces pre-commit authProvider guard for target-only, existing-only, and both-provider transitions without mutating lock or files', async () => {
    const id = '@alice/auth-demo';
    releases.set(`${id}@1.0.0`, { ...signedRelease(id, '1.0.0', 'auth-v1'), providesAuth: true });
    releases.set(`${id}@1.5.0`, { ...signedRelease(id, '1.5.0', 'auth-v15'), providesAuth: true });
    releases.set(`${id}@2.0.0`, { ...signedRelease(id, '2.0.0', 'plain-v2'), providesAuth: false });

    // Target-only without owner-reauthenticated -> 403, lock stays empty
    const denied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@1.0.0`, scope: 'platform' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(await readLockJson(root)).toBeNull();
    const stagedAfterDeny = await fs.readdir(path.join(root, '.kb', 'registry-packages', encodeURIComponent(id))).catch(() => [] as string[]);
    expect(stagedAfterDeny).toHaveLength(0);

    // With owner-reauthenticated -> 201
    const allowed = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE], { ownerReauthenticated: true }),
      payload: { spec: `${id}@1.0.0`, scope: 'platform' },
    });
    expect(allowed.statusCode).toBe(201);

    // Both-provider (auth v1 -> auth v1.5) without owner-reauthenticated -> 403, v1 preserved
    const bothDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@1.5.0`, scope: 'platform' },
    });
    expect(bothDenied.statusCode).toBe(403);
    expect((await readLockJson(root))?.plugins[id]?.version).toBe('1.0.0');

    // Both-provider with owner-reauthenticated -> 201
    const bothAllowed = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE], { ownerReauthenticated: true }),
      payload: { spec: `${id}@1.5.0`, scope: 'platform' },
    });
    expect(bothAllowed.statusCode).toBe(201);

    // Existing-only (auth v1.5 -> plain v2) without owner-reauthenticated -> 403, v1.5 preserved
    const replaceDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@2.0.0`, scope: 'platform' },
    });
    expect(replaceDenied.statusCode).toBe(403);
    const lock = await readLockJson(root);
    expect(lock?.plugins[id]?.version).toBe('1.5.0');
  });

  // case: S-478.6
  it('allows marketplace:read-only auditor to read packages and version history while blocking install, update, and downgrade with 403', async () => {
    const id = '@alice/demo';
    releases.set(`${id}@1.0.0`, signedRelease(id, '1.0.0', 'demo-v1'));
    releases.set(`${id}@2.0.0`, signedRelease(id, '2.0.0', 'demo-v2'));

    const readRes = await server.inject({
      method: 'GET',
      url: '/api/v1/marketplace/packages?scope=platform',
      headers: headers([PERMISSIONS.MARKETPLACE_READ]),
    });
    expect(readRes.statusCode).toBe(200);

    const historyRes = await server.inject({
      method: 'GET',
      url: '/api/v1/marketplace/registry/catalog/packages/alice/demo',
      headers: headers([PERMISSIONS.MARKETPLACE_READ]),
    });
    expect(historyRes.statusCode).toBe(200);
    expect(historyRes.json().versions).toHaveLength(2);

    const installRes = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.MARKETPLACE_READ]),
      payload: { spec: `${id}@2.0.0`, scope: 'platform' },
    });
    expect(installRes.statusCode).toBe(403);
    expect(installRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const updateRes = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/update',
      headers: headers([PERMISSIONS.MARKETPLACE_READ]),
      payload: { packageIds: [id], scope: 'platform' },
    });
    expect(updateRes.statusCode).toBe(403);
    expect(updateRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const downgradeRes = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.MARKETPLACE_READ]),
      payload: { spec: `${id}@1.0.0`, allowDowngrade: true, scope: 'platform' },
    });
    expect(downgradeRes.statusCode).toBe(403);
    expect(downgradeRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
  });

  // case: S-478.4
  it('maps expectedPinRevision mismatch, local-link guard, VERSION_YANKED, and DOWNGRADE_NOT_ALLOWED to structured envelopes', async () => {
    const id = '@alice/demo';
    releases.set(`${id}@1.0.0`, signedRelease(id, '1.0.0', 'v1'));
    releases.set(`${id}@2.0.0`, signedRelease(id, '2.0.0', 'v2'));

    const localDir = path.join(root, 'local-demo');
    await createPluginDir(localDir, id, '1.0.0');
    await writeLocalLinkLock(root, id, './local-demo', false);
    const localPin = computeMarketplacePinRevision({
      source: 'local',
      id,
      version: '',
      link: './local-demo',
    });

    // Local link without replaceLink -> 409 KB_CONFLICT
    const noReplace = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@2.0.0`, scope: 'platform' },
    });
    expect(noReplace.statusCode).toBe(409);
    expect(noReplace.json().error.code).toBe('KB_CONFLICT');

    // Stale expectedPinRevision -> 409 KB_CONFLICT
    const stalePin = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@2.0.0`, scope: 'platform', replaceLink: true, expectedPinRevision: 'deadbeef' },
    });
    expect(stalePin.statusCode).toBe(409);
    expect(stalePin.json().error.code).toBe('KB_CONFLICT');

    // Yanked version -> 403 VERSION_YANKED even with replaceLink:true & allowDowngrade:true
    yankedSpecs.add(`${id}@1.0.0`);
    const yanked = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@1.0.0`, scope: 'platform', replaceLink: true, allowDowngrade: true },
    });
    expect(yanked.statusCode).toBe(403);
    expect(yanked.json().error.code).toBe('VERSION_YANKED');
    yankedSpecs.delete(`${id}@1.0.0`);

    // Valid replaceLink -> 201, preserves enabled:false
    const cutover = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@2.0.0`, scope: 'platform', replaceLink: true, expectedPinRevision: localPin },
    });
    expect(cutover.statusCode).toBe(201);
    const lock = await readLockJson(root);
    expect(lock?.plugins[id]).toMatchObject({ source: 'marketplace', version: '2.0.0', enabled: false });

    // Downgrade without flag -> 409 DOWNGRADE_NOT_ALLOWED
    const denyDown = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@1.0.0`, scope: 'platform' },
    });
    expect(denyDown.statusCode).toBe(409);
    expect(denyDown.json().error.code).toBe('DOWNGRADE_NOT_ALLOWED');

    // Downgrade with allowDowngrade:true -> 201
    const allowDown = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/registry/install',
      headers: headers([PERMISSIONS.PLATFORM_SETTINGS_WRITE]),
      payload: { spec: `${id}@1.0.0`, scope: 'platform', allowDowngrade: true },
    });
    expect(allowDown.statusCode).toBe(201);
  });
});
