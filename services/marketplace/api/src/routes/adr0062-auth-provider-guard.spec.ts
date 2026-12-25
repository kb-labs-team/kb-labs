import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { ILogger } from '@kb-labs/core-platform';
import { createContextLogger } from '@kb-labs/core-platform';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../server.js';

const internalSecret = ['marketplace', 'test', 'secret'].join('-');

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

describe('ADR-0063 Marketplace API wildcard Owner permissions and authProvider owner-reauthenticated guard', () => {
  const servers: Array<Awaited<ReturnType<typeof createServer>>> = [];
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(servers.splice(0).map((s) => s.close()));
    await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
  });

  // Covers S-398.10
  it('blocks non-owner-reauthenticated callers from installing or linking authProvider adapters while allowing reauthenticated Owner with wildcard *', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);

    const adapterDir = await mkdtemp(path.join(tmpdir(), 'marketplace-auth-adapter-'));
    roots.push(adapterDir);
    await writeFile(
      path.join(adapterDir, 'adapter-manifest.json'),
      JSON.stringify({
        schema: 'kb.adapter/1',
        manifestVersion: '1.0.0',
        id: 'corp-ldap-auth',
        name: '@corp/ldap-auth',
        version: '1.0.0',
        type: 'core',
        implements: 'IAuthAdapter',
        networkRequired: true,
      }),
    );

    const uninstallSpy = vi.fn(async () => undefined);
    const enableSpy = vi.fn(async () => undefined);
    const disableSpy = vi.fn(async () => undefined);
    const getEntrySpy = vi.fn(async (_ctx: { scope: 'platform' }, _id: string): Promise<{ primaryKind: string; provides: string[] } | null> => null);
    const service = {
      getEntry: getEntrySpy,
      enable: enableSpy,
      disable: disableSpy,
      install: vi.fn(async () => ({
        installed: [
          {
            id: '@corp/ldap-auth',
            version: '1.0.0',
            primaryKind: 'adapter',
            provides: ['adapter'],
            packageRoot: adapterDir,
            scope: 'platform',
            source: 'registry',
            signatureStatus: 'verified',
          },
        ],
        warnings: [],
        scope: 'platform',
      })),
      installAdapter: vi.fn(async () => ({
        installed: [
          {
            id: '@corp/ldap-auth',
            version: '1.0.0',
            primaryKind: 'adapter',
            provides: ['adapter'],
            packageRoot: adapterDir,
            scope: 'platform',
            source: 'registry',
            signatureStatus: 'verified',
          },
        ],
        warnings: [],
        scope: 'platform',
      })),
      uninstall: uninstallSpy,
      link: vi.fn(async () => ({
        id: '@corp/ldap-auth',
        version: '1.0.0',
        primaryKind: 'adapter',
        provides: ['adapter'],
        packageRoot: adapterDir,
        scope: 'platform',
        source: 'local',
        signatureStatus: 'not-applicable',
      })),
    };

    const server = await createServer({
      service: service as unknown as Parameters<typeof createServer>[0]['service'],
      logger: makeLogger(),
    });
    servers.push(server);

    // 1. Delegated platform admin with `platform-settings:write` (browser-operator, NOT owner-reauthenticated) is blocked with 403!
    const delegatedAdminHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'admin-delegated',
        namespaceId: 'tenant-1',
        tier: 'pro',
        permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE, PERMISSIONS.PLUGINS_WRITE],
      },
      internalSecret,
    );

    const linkDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/link',
      headers: delegatedAdminHeaders,
      payload: { path: adapterDir, scope: 'platform' },
    });
    expect(linkDenied.statusCode).toBe(403);
    expect(linkDenied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(service.link).not.toHaveBeenCalled();

    const adapterInstallDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/adapters/install',
      headers: delegatedAdminHeaders,
      payload: { spec: '@corp/ldap-auth@1.0.0' },
    });
    expect(adapterInstallDenied.statusCode).toBe(403);
    expect(adapterInstallDenied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(uninstallSpy).toHaveBeenCalledWith({ scope: 'platform' }, ['@corp/ldap-auth']);

    // Once installed, enable/disable of an authProvider adapter also requires owner-reauthenticated assurance.
    getEntrySpy.mockImplementation(async (_ctx, id) => (
      id === '@corp/ldap-auth' ? { primaryKind: 'adapter', provides: ['authProvider'] } : null
    ));

    const disableDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/disable',
      headers: delegatedAdminHeaders,
      payload: { packageId: '@corp/ldap-auth', scope: 'platform' },
    });
    expect(disableDenied.statusCode).toBe(403);
    expect(disableDenied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(disableSpy).not.toHaveBeenCalled();

    const enableDenied = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/enable',
      headers: delegatedAdminHeaders,
      payload: { packageId: '@corp/ldap-auth', scope: 'platform' },
    });
    expect(enableDenied.statusCode).toBe(403);
    expect(enableDenied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(enableSpy).not.toHaveBeenCalled();

    // 2. Owner with `owner-reauthenticated` assurance and wildcard `'*'` permission succeeds!
    const ownerReauthHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        userId: 'owner-1',
        namespaceId: 'tenant-1',
        tier: 'enterprise',
        permissions: [WILDCARD_PERMISSION],
      },
      internalSecret,
    );

    const ownerInstallOk = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/adapters/install',
      headers: ownerReauthHeaders,
      payload: { spec: '@corp/ldap-auth@1.0.0' },
    });
    expect(ownerInstallOk.statusCode).toBe(201);

    const ownerDisableOk = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/disable',
      headers: ownerReauthHeaders,
      payload: { packageId: '@corp/ldap-auth', scope: 'platform' },
    });
    expect(ownerDisableOk.statusCode).toBe(200);
    expect(disableSpy).toHaveBeenCalledWith({ scope: 'platform' }, '@corp/ldap-auth');

    const ownerEnableOk = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/enable',
      headers: ownerReauthHeaders,
      payload: { packageId: '@corp/ldap-auth', scope: 'platform' },
    });
    expect(ownerEnableOk.statusCode).toBe(200);
    expect(enableSpy).toHaveBeenCalledWith({ scope: 'platform' }, '@corp/ldap-auth');

    const ownerLinkOk = await server.inject({
      method: 'POST',
      url: '/api/v1/marketplace/packages/link',
      headers: ownerReauthHeaders,
      payload: { path: adapterDir, scope: 'platform' },
    });
    expect(ownerLinkOk.statusCode).toBe(200);
    expect(service.link).toHaveBeenCalledOnce();
  });
});
