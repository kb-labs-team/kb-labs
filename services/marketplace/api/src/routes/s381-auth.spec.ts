import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { ILogger } from '@kb-labs/core-platform';
import { createContextLogger } from '@kb-labs/core-platform';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../server.js';

const internalSecret = 'marketplace-s381-secret';
const adminHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'admin-1',
  namespaceId: 'tenant-1',
  tier: 'pro',
  permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
}, internalSecret);
const memberHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'member-1',
  namespaceId: 'tenant-1',
  tier: 'free',
  permissions: [],
}, internalSecret);
const writerHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'writer-1',
  namespaceId: 'tenant-1',
  tier: 'pro',
  permissions: [PERMISSIONS.PLUGINS_WRITE],
}, internalSecret);
const serviceHeaders = forwardedIdentityHeaders(undefined, internalSecret);

function makeLogger() {
  const base: ILogger = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
    flush: async () => {},
    child: () => base,
  };
  return createContextLogger(base, {
    applicationId: 'marketplace-api-test',
    serviceId: 'marketplace',
    instanceId: 'test',
    layer: 'service',
  });
}

function makeServiceMock() {
  return {
    install: vi.fn(async () => ({ installed: [], warnings: [], scope: 'project' })),
    installAdapter: vi.fn(async () => ({ installed: [], warnings: [], scope: 'platform' })),
    uninstall: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined),
    disable: vi.fn(async () => undefined),
    update: vi.fn(async () => ({ updated: [], warnings: [] })),
    link: vi.fn(async () => ({ id: '@kb-labs/demo', linked: true })),
    unlink: vi.fn(async () => undefined),
    sync: vi.fn(async () => ({ scanned: 0, added: 0, updated: 0 })),
  };
}

describe('Marketplace mutating route auth guards (S-381.2)', () => {
  const servers: Array<Awaited<ReturnType<typeof createServer>>> = [];
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(servers.splice(0).map((s) => s.close()));
    await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
  });

  async function setup() {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'marketplace-s381-'));
    roots.push(projectRoot);
    const service = makeServiceMock();
    const server = await createServer({ service: service as unknown as Parameters<typeof createServer>[0]['service'], logger: makeLogger() });
    servers.push(server);
    return { server, service, projectRoot };
  }

  // case: S-381.2
  it('rejects requests carrying an Origin header across all mutating routes', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const { server, service, projectRoot } = await setup();
    const routes = [
      { url: '/api/v1/marketplace/workspace/sync', payload: { include: ['plugins/*'], scope: 'platform' } },
      { url: '/api/v1/marketplace/workspace/sync', payload: { include: ['plugins/*'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/install', payload: { specs: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/adapters/install', payload: { spec: '@kb-labs/adapter@1.0.0' } },
      { url: '/api/v1/marketplace/packages/uninstall', payload: { packageIds: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/enable', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/disable', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/update', payload: { packageIds: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/link', payload: { path: projectRoot, scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/unlink', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
    ];

    for (const route of routes) {
      const response = await server.inject({
        method: 'POST',
        url: route.url,
        headers: { ...adminHeaders, origin: 'https://evil.example' },
        payload: route.payload,
      });
      expect(response.statusCode, route.url).toBe(403);
      expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    }

    expect(service.sync).not.toHaveBeenCalled();
    expect(service.install).not.toHaveBeenCalled();
    expect(service.installAdapter).not.toHaveBeenCalled();
    expect(service.uninstall).not.toHaveBeenCalled();
    expect(service.enable).not.toHaveBeenCalled();
    expect(service.disable).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.link).not.toHaveBeenCalled();
    expect(service.unlink).not.toHaveBeenCalled();
  });

  // case: S-381.2
  it('requires platform-settings:write on POST /workspace/sync in platform scope', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const { server, service } = await setup();

    const denied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/workspace/sync',
      headers: memberHeaders,
      payload: { include: ['plugins/*'], scope: 'platform' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(service.sync).not.toHaveBeenCalled();

    const allowed = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/workspace/sync',
      headers: adminHeaders,
      payload: { include: ['plugins/*'], scope: 'platform' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(service.sync).toHaveBeenCalledOnce();
  });

  // case: S-381.2
  it('requires verified identity for project-scope mutations when GATEWAY_INTERNAL_SECRET is set', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const { server, service, projectRoot } = await setup();
    const projectRoutes = [
      { url: '/api/v1/marketplace/workspace/sync', payload: { include: ['plugins/*'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/install', payload: { specs: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/uninstall', payload: { packageIds: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/enable', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/disable', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/update', payload: { packageIds: ['@kb-labs/demo'], scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/link', payload: { path: projectRoot, scope: 'project', projectRoot } },
      { url: '/api/v1/marketplace/packages/unlink', payload: { packageId: '@kb-labs/demo', scope: 'project', projectRoot } },
    ];

    for (const route of projectRoutes) {
      const noHeaders = await server.inject({ method: 'POST', url: route.url, payload: route.payload });
      expect(noHeaders.statusCode, `${route.url} no headers`).toBe(401);
      expect(noHeaders.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });

      const serviceOnly = await server.inject({ method: 'POST', url: route.url, headers: serviceHeaders, payload: route.payload });
      expect(serviceOnly.statusCode, `${route.url} service only`).toBe(401);
      expect(serviceOnly.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });

      const member = await server.inject({ method: 'POST', url: route.url, headers: memberHeaders, payload: route.payload });
      expect(member.statusCode, `${route.url} member without plugins:write`).toBe(403);
      expect(member.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });

      const writer = await server.inject({ method: 'POST', url: route.url, headers: writerHeaders, payload: route.payload });
      expect(writer.statusCode, `${route.url} writer`).toBeLessThan(300);
    }

    expect(service.sync).toHaveBeenCalledOnce();
    expect(service.install).toHaveBeenCalledOnce();
    expect(service.uninstall).toHaveBeenCalledOnce();
    expect(service.enable).toHaveBeenCalledOnce();
    expect(service.disable).toHaveBeenCalledOnce();
    expect(service.update).toHaveBeenCalledOnce();
    expect(service.link).toHaveBeenCalledOnce();
    expect(service.unlink).toHaveBeenCalledOnce();
  });

  // case: S-381.2
  it('allows project-scope mutations when GATEWAY_INTERNAL_SECRET is unset (unless Origin is present)', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    const { server, service, projectRoot } = await setup();

    const ok = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/workspace/sync',
      payload: { include: ['plugins/*'], scope: 'project', projectRoot },
    });
    expect(ok.statusCode).toBe(200);
    expect(service.sync).toHaveBeenCalledOnce();

    const crossOrigin = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/workspace/sync',
      headers: { origin: 'https://evil.example' },
      payload: { include: ['plugins/*'], scope: 'project', projectRoot },
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
  });
});
