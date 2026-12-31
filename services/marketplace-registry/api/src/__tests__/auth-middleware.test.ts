import Fastify, { type FastifyRequest, type RouteOptions } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import {
  createRegistryAuthMiddleware,
  deriveRegistryPublisherId,
  hasEffectiveRegistryAdminPermission,
  hasRegistryPublishPermission,
  isAuthorizedOfficialPublisher,
} from '../auth-middleware.js';
import { registerPackageRoutes } from '../routes/packages.js';
import type { RegistryService } from '@kb-labs/marketplace-registry-core';

const headers = { 'x-internal-secret': 'registry-internal-secret' };
const userHeaders = {
  ...headers,
  'x-kb-auth-type': 'user',
  'x-kb-auth-user-id': 'author-1',
  'x-kb-auth-namespace-id': 'tenant-1',
  'x-kb-auth-tier': 'free',
  'x-kb-auth-permissions': '["packages:read"]',
};

describe('registry gateway identity', () => {
  let app: Awaited<ReturnType<typeof Fastify>> | undefined;
  afterEach(async () => { await app?.close(); });

  it('rejects direct or anonymous requests without the gateway secret', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    const handler = vi.fn(async (request: { authContext?: unknown }) => ({ auth: request.authContext ?? null }));
    app.get('/api/v1/my/packages', { config: { registryAccess: 'user' } }, handler);
    await app.ready();

    for (const headers of [{}, { 'x-internal-secret': 'wrong' }]) {
      const response = await app.inject({ method: 'GET', url: '/api/v1/my/packages', headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('accepts only gateway-authenticated identity and does not require a user bearer token', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    app.get('/api/v1/my/packages', { config: { registryAccess: 'user' } }, async (request: { authContext?: unknown }) => ({ auth: request.authContext }));
    await app.ready();

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/my/packages',
      headers: {
        'x-internal-secret': 'registry-internal-secret',
        'x-kb-auth-type': 'user',
        'x-kb-auth-user-id': 'member-1',
        'x-kb-auth-namespace-id': 'tenant-1',
        'x-kb-auth-tier': 'free',
        'x-kb-auth-permissions': '["packages:read"]',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      auth: { type: 'user', userId: 'member-1', namespaceId: 'tenant-1', permissions: ['packages:read'] },
    });
  });

  it('allows gateway-only access to public catalog reads but not protected routes', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    const catalog = vi.fn(async (request: { authContext?: unknown }) => ({ auth: request.authContext ?? null }));
    const protectedHandler = vi.fn(async () => ({ ok: true }));
    app.get('/api/v1/packages', { config: { registryAccess: 'public' } }, catalog);
    app.get('/api/v1/my/packages', { config: { registryAccess: 'user' } }, protectedHandler);
    await app.ready();

    const headers = { 'x-internal-secret': 'registry-internal-secret' };
    const publicRead = await app.inject({ method: 'GET', url: '/api/v1/packages', headers });
    expect(publicRead.statusCode).toBe(200);
    expect(publicRead.json()).toEqual({ auth: null });

    const protectedRead = await app.inject({ method: 'GET', url: '/api/v1/my/packages', headers });
    expect(protectedRead.statusCode).toBe(401);
    expect(protectedRead.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });
    expect(protectedHandler).not.toHaveBeenCalled();
  });

  it('rejects direct public Registry reads without the Gateway secret', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    const handler = vi.fn(async () => ({ ok: true }));
    app.get('/api/v1/packages/:handle/:name/:version/tarball', { config: { registryAccess: 'public' } }, handler);
    await app.ready();

    for (const headers of [
      {},
      { 'x-internal-secret': 'wrong' },
      { 'x-kb-auth-type': 'user', 'x-kb-auth-user-id': 'forged-user' },
    ]) {
      const response = await app.inject({
        method: 'GET', url: '/api/v1/packages/acme/widget/1.0.0/tarball', headers,
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('declares an access class for every registered marketplace route', async () => {
    app = Fastify();
    const routes: Array<{ method: string | undefined; url: string | undefined; access: unknown }> = [];
    app.addHook('onRoute', (route: RouteOptions) => {
      routes.push({
        method: Array.isArray(route.method) ? route.method.join(',') : route.method,
        url: route.url,
        access: route.config?.registryAccess,
      });
    });
    registerPackageRoutes(app, {} as RegistryService);
    await app.ready();

    expect(routes.length).toBeGreaterThan(0);
    expect(routes.every((route) => ['public', 'service', 'user', 'publisher', 'admin'].includes(String(route.access)))).toBe(true);

    const mutationPaths = [
      '/api/v1/packages/publish',
      '/api/v1/packages/:handle/:name/channels/:channel/promote',
      '/api/v1/packages/:handle/:name/meta',
      '/api/v1/packages/:handle/:name/:version/yank',
      '/api/v1/packages/:handle/:name/deprecate',
      '/api/v1/packages/:handle/:name/share/allowlist',
      '/api/v1/packages/:handle/:name/share/token',
    ];
    for (const url of mutationPaths) {
      expect(routes.find((r) => r.url === url)?.access, `expected publisher access on ${url}`).toBe('publisher');
    }
  });

  // case: S-401.10
  it('requires an authenticated identity for user routes and canonical registry admin permission for admin routes', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    app.get('/user', { config: { registryAccess: 'user' } }, async (request: FastifyRequest) => ({ auth: request.authContext }));
    app.get('/admin', { config: { registryAccess: 'admin' } }, async () => ({ ok: true }));
    await app.ready();

    const serviceUser = await app.inject({ method: 'GET', url: '/user', headers });
    expect(serviceUser.statusCode).toBe(401);
    expect(serviceUser.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });

    const identity = await app.inject({ method: 'GET', url: '/user', headers: userHeaders });
    expect(identity.statusCode).toBe(200);
    expect(identity.json()).toMatchObject({ auth: { namespaceId: 'tenant-1' } });

    const nonAdmin = await app.inject({ method: 'GET', url: '/admin', headers: userHeaders });
    expect(nonAdmin.statusCode).toBe(403);
    expect(nonAdmin.json()).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN', details: { permission: PERMISSIONS.REGISTRY_ADMIN } },
    });

    // Legacy magic "admin" string is rejected; canonical PERMISSIONS.REGISTRY_ADMIN, PERMISSIONS.PLATFORM_SETTINGS_WRITE, and "*" are allowed
    const legacyMagicAdmin = await app.inject({
      method: 'GET',
      url: '/admin',
      headers: { ...userHeaders, 'x-kb-auth-permissions': '["admin"]' },
    });
    expect(legacyMagicAdmin.statusCode).toBe(403);

    for (const perm of [PERMISSIONS.REGISTRY_ADMIN, PERMISSIONS.PLATFORM_SETTINGS_WRITE, '*']) {
      const allowedAdmin = await app.inject({
        method: 'GET',
        url: '/admin',
        headers: { ...userHeaders, 'x-kb-auth-permissions': JSON.stringify([perm]) },
      });
      expect(allowedAdmin.statusCode, `perm=${perm}`).toBe(200);
    }

    // Expired authorityValidUntil fails closed (401)
    const expiredIdentity = await app.inject({
      method: 'GET',
      url: '/user',
      headers: { ...userHeaders, 'x-kb-auth-valid-until': String(Date.now() - 1000) },
    });
    expect(expiredIdentity.statusCode).toBe(401);
  });

  it('allows only service identity on service routes', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    app.get('/service', { config: { registryAccess: 'service' } }, async () => ({ ok: true }));
    await app.ready();

    const service = await app.inject({ method: 'GET', url: '/service', headers });
    expect(service.statusCode).toBe(200);

    const user = await app.inject({ method: 'GET', url: '/service', headers: userHeaders });
    expect(user.statusCode).toBe(401);
  });

  // case: S-026.10
  it('derives distinct RegistryPublisherPrincipal IDs per user within the same tenant', () => {
    const alice = deriveRegistryPublisherId({
      type: 'user',
      userId: 'usr_alice',
      namespaceId: 'tenant-1',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
    });
    const bob = deriveRegistryPublisherId({
      type: 'user',
      userId: 'usr_bob',
      namespaceId: 'tenant-1',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
    });
    expect(alice).toBe('user:tenant-1:usr_alice');
    expect(bob).toBe('user:tenant-1:usr_bob');
    expect(alice).not.toBe(bob);

    const machine = deriveRegistryPublisherId({
      type: 'machine',
      userId: 'host_1',
      namespaceId: 'ns-machine',
      tier: 'free',
      permissions: ['host:connect'],
    });
    expect(machine).toBe('ns-machine');
  });

  // case: S-026.10
  it('enforces registry:publish permission AND patAllowedPermissions independently on publisher routes', async () => {
    app = Fastify();
    app.addHook('onRequest', createRegistryAuthMiddleware('registry-internal-secret'));
    app.post('/publish', { config: { registryAccess: 'publisher' } }, async (request: FastifyRequest) => ({
      publisher: (request as FastifyRequest & { registryPublisher?: unknown }).registryPublisher,
    }));
    await app.ready();

    // Missing identity -> 401
    expect((await app.inject({ method: 'POST', url: '/publish', headers })).statusCode).toBe(401);

    // User with registry:publish -> 200
    const allowed = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: {
        ...userHeaders,
        'x-kb-auth-user-id': 'usr_alice',
        'x-kb-auth-permissions': JSON.stringify([PERMISSIONS.REGISTRY_PUBLISH]),
      },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({
      publisher: {
        publisherId: 'user:tenant-1:usr_alice',
        permissions: [PERMISSIONS.REGISTRY_PUBLISH],
      },
    });

    // Wildcard user without PAT restriction -> 200
    const wildcard = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: { ...userHeaders, 'x-kb-auth-permissions': JSON.stringify(['*']) },
    });
    expect(wildcard.statusCode).toBe(200);

    // Broad account holding restricted PAT lacking registry:publish -> 403
    const restrictedPat = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: {
        ...userHeaders,
        'x-kb-auth-permissions': JSON.stringify(['*']),
        'x-kb-auth-pat-permissions': JSON.stringify([PERMISSIONS.PROJECTS_READ]),
      },
    });
    expect(restrictedPat.statusCode).toBe(403);
    expect(restrictedPat.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: PERMISSIONS.REGISTRY_PUBLISH },
      },
    });

    // Broad account holding PAT explicitly scoped to registry:publish -> 200
    const scopedPat = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: {
        ...userHeaders,
        'x-kb-auth-permissions': JSON.stringify(['*']),
        'x-kb-auth-pat-permissions': JSON.stringify([PERMISSIONS.REGISTRY_PUBLISH]),
      },
    });
    expect(scopedPat.statusCode).toBe(200);

    // Non-publisher permissions (plugins:write, packages:read, empty) -> 403
    for (const perms of [[PERMISSIONS.PLUGINS_WRITE], ['packages:read'], []]) {
      const denied = await app.inject({
        method: 'POST',
        url: '/publish',
        headers: { ...userHeaders, 'x-kb-auth-permissions': JSON.stringify(perms) },
      });
      expect(denied.statusCode, `perms=${JSON.stringify(perms)}`).toBe(403);
    }

    // Machine token holding only host:connect -> 403
    const machineDenied = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: {
        ...headers,
        'x-kb-auth-type': 'machine',
        'x-kb-auth-user-id': 'host_1',
        'x-kb-auth-namespace-id': 'ns-1',
        'x-kb-auth-tier': 'free',
        'x-kb-auth-permissions': JSON.stringify(['host:connect']),
      },
    });
    expect(machineDenied.statusCode).toBe(403);

    // Expired authorityValidUntil -> 401
    const expired = await app.inject({
      method: 'POST',
      url: '/publish',
      headers: {
        ...userHeaders,
        'x-kb-auth-permissions': JSON.stringify([PERMISSIONS.REGISTRY_PUBLISH]),
        'x-kb-auth-valid-until': String(Date.now() - 1000),
      },
    });
    expect(expired.statusCode).toBe(401);

    expect(hasRegistryPublishPermission({
      type: 'user',
      userId: 'u1',
      namespaceId: 't1',
      tier: 'free',
      permissions: ['*'],
      patAllowedPermissions: [PERMISSIONS.REGISTRY_PUBLISH],
    })).toBe(true);
    expect(hasRegistryPublishPermission({
      type: 'user',
      userId: 'u1',
      namespaceId: 't1',
      tier: 'free',
      permissions: ['*'],
      patAllowedPermissions: [PERMISSIONS.PLUGINS_READ],
    })).toBe(false);
  });

  // case: S-338.1
  it('enforces effective registry admin permissions and official publisher allowlist', () => {
    const isAllowlisted = (candidate: string) =>
      candidate === 'kblabs-cloud' ||
      candidate === 'ns-official-machine' ||
      candidate === 'user:tenant-a:usr_pinned';

    // Exact machine publisherId
    expect(isAuthorizedOfficialPublisher({
      type: 'machine',
      userId: 'svc_release',
      namespaceId: 'ns-official-machine',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
    }, isAllowlisted)).toBe(true);

    // Exact user:<tenant>:<userId>
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_pinned',
      namespaceId: 'tenant-a',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
    }, isAllowlisted)).toBe(true);

    // Tenant-allowlisted user with registry:admin
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_admin',
      namespaceId: 'kblabs-cloud',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH, PERMISSIONS.REGISTRY_ADMIN],
    }, isAllowlisted)).toBe(true);

    // Tenant-allowlisted user with platform:settings:write
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_settings_admin',
      namespaceId: 'kblabs-cloud',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
    }, isAllowlisted)).toBe(true);

    // Tenant-allowlisted community registry-author -> false
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_community',
      namespaceId: 'kblabs-cloud',
      tier: 'free',
      permissions: [PERMISSIONS.REGISTRY_PUBLISH],
    }, isAllowlisted)).toBe(false);

    // Tenant-allowlisted org-admin with narrowed PAT lacking admin permission -> false
    const narrowedAdmin = {
      type: 'user' as const,
      userId: 'usr_admin',
      namespaceId: 'kblabs-cloud',
      tier: 'free' as const,
      permissions: ['*'],
      patAllowedPermissions: [PERMISSIONS.REGISTRY_PUBLISH],
    };
    expect(hasEffectiveRegistryAdminPermission(narrowedAdmin)).toBe(false);
    expect(isAuthorizedOfficialPublisher(narrowedAdmin, isAllowlisted)).toBe(false);

    // Unlisted tenant org-admin -> false
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_other_admin',
      namespaceId: 'other-tenant',
      tier: 'free',
      permissions: ['*'],
    }, isAllowlisted)).toBe(false);

    // Empty allowlist -> false (fail-closed)
    expect(isAuthorizedOfficialPublisher({
      type: 'user',
      userId: 'usr_admin',
      namespaceId: 'kblabs-cloud',
      tier: 'free',
      permissions: ['*'],
    }, () => false)).toBe(false);
  });
});
