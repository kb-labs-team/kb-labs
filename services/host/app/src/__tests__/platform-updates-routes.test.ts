import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERMISSIONS, type AuthenticatedPrincipal } from '@kb-labs/core-contracts';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  buildCompatibilityPreflight,
  createPlatformUpdatesRoutes,
  readInstalledReceiptVersion,
  readMarketplaceV3InstalledPlugins,
  sanitizeReleaseNotesMarkdown,
  validateCatalogUrl,
  type InstalledExtensionInfo,
} from '../platform-updates-routes.js';
import {
  createLauncherControlClient,
  LauncherControlError,
  type LauncherControlClient,
} from '../launcher-control-client.js';
import { createPlatformAdaptersRoutes } from '../platform-adapters-routes.js';

function makeAuthContext(overrides: Partial<AuthContext> & { isOwner?: boolean } = {}): AuthContext {
  return {
    type: 'user',
    source: 'browser-session',
    userId: 'usr_admin',
    namespaceId: 'local',
    permissions: [
      PERMISSIONS.PLATFORM_SETTINGS_READ,
      PERMISSIONS.PLATFORM_SETTINGS_WRITE,
      PERMISSIONS.PLATFORM_UPDATES_MANAGE,
    ],
    assurance: 'browser-operator',
    isOwner: true,
    ...overrides,
  } as AuthContext;
}

function makePrincipal(auth: AuthContext): AuthenticatedPrincipal {
  if (auth.source === 'api-token') {
    return {
      kind: 'pat',
      tokenId: 'tok_1',
      ownerUserId: auth.userId,
      tenantId: auth.namespaceId,
      assurance: 'none',
      allowedProjectIds: [],
      allowedPermissions: auth.permissions,
    };
  }
  const extra = auth as unknown as { assurance?: string; isOwner?: boolean };
  return {
    kind: 'human',
    userId: auth.userId,
    tenantId: auth.namespaceId,
    source: 'browser-session',
    assurance: (extra.assurance ?? 'browser-operator') as 'browser-operator',
    isOwner: extra.isOwner ?? false,
  };
}

function makeStubLauncher(overrides: Partial<LauncherControlClient> = {}): LauncherControlClient {
  return {
    isAvailable: async () => true,
    getStatus: async () => ({
      ok: true,
      protocol: 1,
      launcher: { version: '2.124.0', pid: 1234, startedAt: '2026-12-29T00:00:00Z' },
    }),
    prepareRestart: async (input) => ({
      deduplicated: false,
      operation: {
        operationId: 'rst_1',
        status: 'prepared',
        priorBootId: input.priorBootId,
        targetVersion: input.targetVersion,
        startedAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      },
    }),
    commitRestart: async () => ({
      operationId: 'rst_1',
      status: 'succeeded',
      startedAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
    }),
    getRestartOperation: async () => null,
    readLastRestartOperation: async () => null,
    applyUpdate: async (input) => ({
      deduplicated: false,
      operation: {
        operationId: 'upd_1',
        phase: 'staging',
        targetVersion: input.targetVersion,
        channel: input.channel,
        catalogDigest: input.catalogDigest,
        installedVersion: '2.124.0',
        runningVersion: '2.124.0',
        startedAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      },
    }),
    getUpdateOperation: async (id) =>
      id === 'upd_1'
        ? {
            operationId: 'upd_1',
            phase: 'pendingRestart',
            targetVersion: '3.0.0',
            channel: 'stable',
            catalogDigest: 'sha256:abc',
            installedVersion: '3.0.0',
            runningVersion: '2.124.0',
            startedAt: '2026-12-29T00:00:00Z',
            updatedAt: '2026-12-29T00:00:00Z',
          }
        : null,
    readLastUpdateOperation: async () => null,
    ...overrides,
  };
}

describe('platform-updates-routes (ADR-0073 / S-474)', () => {
  let catalogServer: http.Server;
  let catalogUrl = '';
  let catalogBody: Record<string, unknown> = {};
  let catalogHits = 0;

  beforeAll(async () => {
    catalogServer = http.createServer((_req, res) => {
      catalogHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(catalogBody));
    });
    await new Promise<void>((resolve) => {
      catalogServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = catalogServer.address() as { port: number };
    catalogUrl = `http://127.0.0.1:${addr.port}/release-index.json`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      catalogServer.close(() => resolve());
    });
  });

  // case: S-474.14
  it('enforces SSRF protection on release catalog URLs', async () => {
    expect((await validateCatalogUrl('http://releases.kblabs.ru/index.json')).ok).toBe(false);
    expect((await validateCatalogUrl('https://evil.example.com/index.json')).ok).toBe(false);
    expect(
      (
        await validateCatalogUrl('https://releases.kblabs.ru/index.json', {
          lookupHost: async () => [{ address: '169.254.169.254', family: 4 }],
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateCatalogUrl('https://releases.kblabs.ru/index.json', {
          lookupHost: async () => [{ address: '10.0.0.5', family: 4 }],
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateCatalogUrl('https://releases.kblabs.ru/index.json', {
          lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
        })
      ).ok,
    ).toBe(true);
  });

  // case: S-474.3
  it('sanitizes untrusted HTML, scripts, and dangerous URLs from release notes', () => {
    const cleaned = sanitizeReleaseNotesMarkdown(
      '### Added\n- Feature <script>alert(1)</script> [click](javascript:alert(2)) <img src=x onerror=alert(3)>',
    );
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('javascript:');
    expect(cleaned).not.toContain('<img');
    expect(cleaned).toContain('### Added');
    expect(cleaned).toContain('click');
  });

  // case: S-474.9
  it('classifies installed extensions into compatible, autoUpdatable, pausablePlugins, and blockingAdapters', () => {
    const exts: InstalledExtensionInfo[] = [
      { id: 'ok-plugin', name: 'OK', kind: 'plugin', version: '1.0.0', platformRange: '>=2.0.0' },
      {
        id: 'agents',
        name: 'Agents',
        kind: 'plugin',
        version: '1.4.0',
        platformRange: '^2.0.0',
        marketplaceLatestVersion: '2.0.0',
        marketplaceLatestPlatformRange: '^3.0.0',
      },
      { id: 'clickup', name: 'ClickUp', kind: 'plugin', version: '1.0.0', platformRange: '^2.0.0' },
      { id: 'sqlite', name: 'SQLite', kind: 'adapter', required: true, version: '1.0.0', platformRange: '^2.0.0' },
    ];
    const preflight = buildCompatibilityPreflight(exts, '3.0.0');
    expect(preflight.compatible.map((x) => x.id)).toEqual(['ok-plugin']);
    expect(preflight.autoUpdatable.map((x) => `${x.id}:${x.toVersion}`)).toEqual(['agents:2.0.0']);
    expect(preflight.pausablePlugins.map((x) => x.id)).toEqual(['clickup']);
    expect(preflight.blockingAdapters.map((x) => x.id)).toEqual(['sqlite']);

    // Major upgrades fail closed on undeclared compatibility ranges (P0 #4).
    const undeclared = buildCompatibilityPreflight(
      [
        { id: 'untyped-plugin', name: 'Untyped Plugin', kind: 'plugin', version: '1.0.0' },
        { id: 'untyped-adapter', name: 'Untyped Adapter', kind: 'adapter', required: true, version: '1.0.0' },
      ],
      '3.0.0',
      undefined,
      { isMajorUpgrade: true },
    );
    expect(undeclared.compatible).toHaveLength(0);
    expect(undeclared.pausablePlugins.map((x) => x.id)).toEqual(['untyped-plugin']);
    expect(undeclared.blockingAdapters.map((x) => x.id)).toEqual(['untyped-adapter']);
  });

  // case: S-474.1
  // case: S-474.14
  it('parses real kb.create.release-index/v2 channels map, streams byte-limit rejection, and fails closed on stale apply refresh', async () => {
    catalogBody = {
      schema: 'kb.create.release-index/v2',
      digest: 'sha256:index-v2',
      channels: { stable: '2.125.0', canary: '2.126.0-canary.abc' },
      platforms: [
        { version: '2.125.0', releaseNotes: 'Stable release' },
        { version: '2.126.0-canary.abc', releaseNotes: 'Canary release' },
      ],
    };

    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    await app.register(createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher(),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
      getCurrentVersion: async () => ({ version: '2.124.0', channel: 'stable' }),
    }));

    const okRes = await app.inject({ method: 'GET', url: '/api/v1/admin/platform/updates' });
    expect(okRes.statusCode).toBe(200);
    // Stable channel must NOT jump to canary 2.126.0-canary.abc.
    expect(okRes.json().data.availableUpdate.targetVersion).toBe('2.125.0');
    await app.close();

    // Streaming byte limit aborts oversized body without buffering everything.
    const bigApp = Fastify();
    bigApp.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    let cancelled = false;
    await bigApp.register(createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher(),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
      fetchImpl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(5 * 1024 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    }));
    const bigRes = await bigApp.inject({ method: 'GET', url: '/api/v1/admin/platform/updates' });
    expect(bigRes.statusCode).toBe(200);
    expect(bigRes.json().data.lastError.code).toBe('KB_UPDATE_DOWNLOAD_FAILED');
    expect(cancelled).toBe(true);
    await bigApp.close();

    // Apply MUST fail closed (503) when fresh revalidation fails, never falling back to stale cache.
    let shouldFail = false;
    const staleApp = Fastify();
    staleApp.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    await staleApp.register(createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher(),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
      getCurrentVersion: async () => ({ version: '2.124.0', channel: 'stable' }),
      fetchImpl: async () => {
        if (shouldFail) {throw new Error('network down');}
        return new Response(JSON.stringify(catalogBody), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    }));
    await staleApp.inject({ method: 'GET', url: '/api/v1/admin/platform/updates' });
    shouldFail = true;
    const applyRes = await staleApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: {
        host: 'localhost:80',
        origin: 'http://localhost',
        cookie: 'kb_access=tok; kb_csrf=c',
        'x-csrf-token': 'c',
      },
      payload: { targetVersion: '2.125.0', channel: 'stable', catalogDigest: 'sha256:index-v2' },
    });
    expect(applyRes.statusCode).toBe(503);
    expect(applyRes.json().error.code).toBe('KB_UPDATE_DOWNLOAD_FAILED');
    await staleApp.close();
  });

  // case: S-474.14
  it('makes zero outbound requests when updates.checkEnabled is false', async () => {
    catalogHits = 0;
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    const routes = createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher(),
      platformConfig: { updates: { checkEnabled: false, indexUrl: catalogUrl } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
    });
    await app.register(routes);
    const getRes = await app.inject({ method: 'GET', url: '/api/v1/admin/platform/updates' });
    const postRes = await app.inject({ method: 'POST', url: '/api/v1/admin/platform/updates/check' });
    expect(getRes.statusCode).toBe(200);
    expect(postRes.statusCode).toBe(200);
    expect(getRes.json().data.checkEnabled).toBe(false);
    expect(catalogHits).toBe(0);
    await app.close();
  });

  // case: S-474.4
  // case: S-474.7
  // case: S-474.13
  it('enforces stale catalog digest, container 409, and RBAC/CSRF/source boundaries', async () => {
    catalogHits = 0;
    catalogBody = {
      digest: 'sha256:fresh-v3',
      platforms: [
        {
          version: '2.125.0',
          channel: 'stable',
          releaseNotes: '## 2.125.0\nPatch fixes',
        },
        {
          version: '3.0.0',
          channel: 'stable',
          breaking: true,
          releaseNotes: '## 3.0.0\nMajor release <script>bad()</script>',
        },
      ],
    };

    const browserHeaders = {
      host: 'localhost:80',
      origin: 'http://localhost',
      cookie: 'kb_access=tok; kb_csrf=csrf123',
      'x-csrf-token': 'csrf123',
    };

    // Container mode rejects apply with 409 KB_UPDATE_SELF_UPDATE_UNSUPPORTED.
    const containerApp = Fastify();
    containerApp.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    await containerApp.register(createPlatformUpdatesRoutes({
      platformRoot: '/app',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher({ isAvailable: async () => false }),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'container' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
    }));

    const containerApply = await containerApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(containerApply.statusCode).toBe(409);
    expect(containerApply.json().error.code).toBe('KB_UPDATE_SELF_UPDATE_UNSUPPORTED');
    await containerApp.close();

    // Local-managed mode: valid apply returns 202, stale digest returns 409, PAT/missing CSRF/tenant-admin return 403.
    let currentAuth = makeAuthContext();
    let installedExts: InstalledExtensionInfo[] = [];
    const localApp = Fastify();
    localApp.addHook('onRequest', async (req) => {
      const r = req as typeof req & { authContext?: AuthContext; principal?: unknown };
      r.authContext = currentAuth;
      r.principal = makePrincipal(currentAuth);
    });
    await localApp.register(createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      multiTenantHost: true,
      launcherClient: makeStubLauncher(),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
      listInstalledExtensions: async () => installedExts,
    }));

    const statusRes = await localApp.inject({ method: 'GET', url: '/api/v1/admin/platform/updates' });
    expect(statusRes.statusCode).toBe(200);
    const data = statusRes.json().data;
    expect(data.availableUpdate.targetVersion).toBe('3.0.0');
    expect(data.availableUpdate.releaseNotes).toHaveLength(2);
    expect(data.availableUpdate.releaseNotes[1].notes).not.toContain('<script');
    expect(data.availableUpdate.operatorCommands.local).toBe('kb-create update --platform-version 3.0.0');

    // Stale digest rejected.
    const staleRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:stale' },
    });
    expect(staleRes.statusCode).toBe(409);
    expect(staleRes.json().error.code).toBe('KB_UPDATE_STALE_PLAN');

    // Unimplemented coordinated plugin update / pausing is hard-blocked fail-closed (P0-5).
    installedExts = [
      {
        id: 'agents',
        name: 'Agents',
        kind: 'plugin',
        version: '1.4.0',
        platformRange: '^2.0.0',
        marketplaceLatestVersion: '2.0.0',
        marketplaceLatestPlatformRange: '^3.0.0',
      },
    ];
    const coordBlockedRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(coordBlockedRes.statusCode).toBe(409);
    expect(coordBlockedRes.json().error.code).toBe('KB_UPDATE_INCOMPATIBLE');
    installedExts = [
      {
        id: 'clickup',
        name: 'ClickUp',
        kind: 'plugin',
        version: '1.0.0',
        platformRange: '^2.0.0',
      },
    ];
    const pauseBlockedRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(pauseBlockedRes.statusCode).toBe(409);
    expect(pauseBlockedRes.json().error.code).toBe('KB_UPDATE_INCOMPATIBLE');
    installedExts = [];

    // Valid apply accepted asynchronously when no unsupported plugin actions are required.
    const applyRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(applyRes.statusCode).toBe(202);
    expect(applyRes.json().data.operationId).toBe('upd_1');

    // Missing CSRF rejected.
    const noCsrf = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: { host: 'localhost:80', origin: 'http://localhost', cookie: 'kb_access=tok; kb_csrf=csrf123' },
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Delegated PAT rejected.
    currentAuth = makeAuthContext({ source: 'api-token' });
    const patRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(patRes.statusCode).toBe(403);

    // Non-owner tenant admin on multi-tenant host rejected.
    currentAuth = makeAuthContext({ isOwner: false });
    const tenantAdminRes = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(tenantAdminRes.statusCode).toBe(403);

    // Read-only admin rejected on mutate.
    currentAuth = makeAuthContext({ permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ] });
    const roApply = await localApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(roApply.statusCode).toBe(403);

    await localApp.close();

    // Concurrent lock conflict surfaces 409 KB_UPDATE_CONFLICT.
    const conflictApp = Fastify();
    conflictApp.addHook('onRequest', async (req) => {
      (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
    });
    await conflictApp.register(createPlatformUpdatesRoutes({
      platformRoot: '/tmp/install/versions/2.124.0',
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher({
        applyUpdate: async () => {
          throw new LauncherControlError(409, { code: 'KB_UPDATE_CONFLICT', message: 'locked' }, 'locked');
        },
      }),
      platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
      allowlistedMirrors: [new URL(catalogUrl).origin],
    }));
    const conflictRes = await conflictApp.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/updates/apply',
      headers: browserHeaders,
      payload: { targetVersion: '3.0.0', channel: 'stable', catalogDigest: 'sha256:fresh-v3' },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('KB_UPDATE_CONFLICT');
    await conflictApp.close();
  });

  // case: S-474.5
  // case: S-474.13
  it('enforces server-side pending-update authorization and operationId-bound interrupt on /restart', async () => {
    const browserHeaders = {
      host: 'localhost:80',
      origin: 'http://localhost',
      cookie: 'kb_access=tok; kb_csrf=csrf123',
      'x-csrf-token': 'csrf123',
    };
    let currentAuth = makeAuthContext({
      permissions: [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
    });
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      const r = req as typeof req & { authContext?: AuthContext; principal?: unknown };
      r.authContext = currentAuth;
      r.principal = makePrincipal(currentAuth);
    });
    const tmpRoot = mkdtempSync(path.join(tmpdir(), 'kb-upd-restart-'));
    mkdirSync(path.join(tmpRoot, '.kb'), { recursive: true });
    let capturedUpdateOperationId: string | undefined;
    await app.register(createPlatformAdaptersRoutes({
      platformRoot: tmpRoot,
      bootId: 'boot-1',
      authEnabled: true,
      launcherClient: makeStubLauncher({
        prepareRestart: async (input) => {
          capturedUpdateOperationId = input.updateOperationId;
          return {
            deduplicated: false,
            operation: {
              operationId: 'rst_1',
              status: 'prepared',
              priorBootId: input.priorBootId,
              targetVersion: input.targetVersion,
              updateOperationId: input.updateOperationId,
              startedAt: '2026-12-29T00:00:00Z',
              updatedAt: '2026-12-29T00:00:00Z',
            },
          };
        },
        readLastUpdateOperation: async () => ({
          operationId: 'upd_pending_7',
          phase: 'pendingRestart',
          targetVersion: '3.0.0',
          channel: 'stable',
          catalogDigest: 'sha256:v3',
          installedVersion: '3.0.0',
          runningVersion: '2.124.0',
          startedAt: '2026-12-29T00:00:00Z',
          updatedAt: '2026-12-29T00:00:00Z',
        }),
      }),
    }));

    // Caller omits targetVersion and lacks PLATFORM_UPDATES_MANAGE -> STILL DENIED 403!
    const downgraded = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/restart',
      headers: browserHeaders,
      payload: { interrupt: false },
    });
    expect(downgraded.statusCode).toBe(403);

    // Caller with PLATFORM_UPDATES_MANAGE but missing operationId -> 409!
    currentAuth = makeAuthContext();
    const missingOpId = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/restart',
      headers: browserHeaders,
      payload: { interrupt: false },
    });
    expect(missingOpId.statusCode).toBe(409);
    expect(missingOpId.json().error.code).toBe('KB_UPDATE_CONFLICT');

    // Caller with PLATFORM_UPDATES_MANAGE but wrong operationId even without interrupt -> 409!
    const mismatchNonInterrupt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/restart',
      headers: browserHeaders,
      payload: { interrupt: false, operationId: 'upd_wrong' },
    });
    expect(mismatchNonInterrupt.statusCode).toBe(409);
    expect(mismatchNonInterrupt.json().error.code).toBe('KB_UPDATE_CONFLICT');

    // Wrong operationId on interrupt -> 409!
    const unboundInterrupt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/restart',
      headers: browserHeaders,
      payload: { interrupt: true, operationId: 'upd_wrong' },
    });
    expect(unboundInterrupt.statusCode).toBe(409);
    expect(unboundInterrupt.json().error.code).toBe('KB_UPDATE_CONFLICT');

    // Bound interrupt succeeds with 202 Accepted and passes updateOperationId to prepareRestart.
    const boundInterrupt = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/platform/restart',
      headers: browserHeaders,
      payload: { interrupt: true, operationId: 'upd_pending_7' },
    });
    expect(boundInterrupt.statusCode, boundInterrupt.body).toBe(202);
    expect(capturedUpdateOperationId).toBe('upd_pending_7');
    await app.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // case: S-474.1
  // case: S-474.9
  it('discovers canonical v2 receipt, installer/host/control.json, and Marketplace v3 lock plugins', async () => {
    const installRoot = mkdtempSync(path.join(tmpdir(), 'kb-canonical-layout-'));
    try {
      const currentRoot = path.join(installRoot, 'current');
      const controlDir = path.join(installRoot, 'installer', 'host');
      const pluginDir = path.join(currentRoot, 'plugins', 'demo');
      mkdirSync(path.join(currentRoot, '.kb', 'v2'), { recursive: true });
      mkdirSync(controlDir, { recursive: true });
      mkdirSync(pluginDir, { recursive: true });

      // Canonical .kb/v2/receipt.json with plan.platformChannel.
      writeFileSync(
        path.join(currentRoot, '.kb', 'v2', 'receipt.json'),
        JSON.stringify({
          plan: {
            platformChannel: 'canary',
            serviceGraph: { platformVersion: '2.125.0-canary.1' },
          },
        }),
      );
      const receipt = await readInstalledReceiptVersion(currentRoot);
      expect(receipt).toEqual({ version: '2.125.0-canary.1', channel: 'canary' });

      // Canonical Marketplace v3 lock using plugins (enabled:false skipped) and package.json compatibility.
      writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: '@kb-labs/demo-plugin',
          kbLabs: { compatibility: { platformRange: '^2.0.0' } },
        }),
      );
      writeFileSync(
        path.join(currentRoot, '.kb', 'marketplace.lock'),
        JSON.stringify({
          schema: 'kb.marketplace/3',
          plugins: {
            '@kb-labs/demo-plugin': {
              version: '1.2.3',
              enabled: true,
              source: 'platform',
              integrity: 'sha256-abc',
              package: '@kb-labs/demo-plugin',
              resolvedPath: 'plugins/demo',
            },
            '@kb-labs/disabled-plugin': {
              version: '0.1.0',
              enabled: false,
              source: 'platform',
              integrity: 'sha256-def',
              package: '@kb-labs/disabled-plugin',
              resolvedPath: 'plugins/disabled',
            },
          },
          adapters: {},
        }),
      );
      const plugins = readMarketplaceV3InstalledPlugins(currentRoot);
      expect(plugins).toEqual([
        {
          id: '@kb-labs/demo-plugin',
          name: '@kb-labs/demo-plugin',
          kind: 'plugin',
          version: '1.2.3',
          required: false,
          platformRange: '^2.0.0',
        },
      ]);

      // Canonical installer/host/control.json discovered by createLauncherControlClient.
      const controlServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            protocol: 1,
            launcher: { version: '2.125.0-canary.1', pid: 999, startedAt: '2026-12-29T00:00:00Z' },
          }),
        );
      });
      await new Promise<void>((resolve) => {
        controlServer.listen(0, '127.0.0.1', resolve);
      });
      try {
        const addr = controlServer.address() as { port: number };
        writeFileSync(
          path.join(controlDir, 'control.json'),
          JSON.stringify({
            protocol: 1,
            address: `127.0.0.1:${addr.port}`,
            token: 'test-control-token-placeholder-00',
            pid: 999,
          }),
        );
        const client = createLauncherControlClient({ platformRoot: currentRoot, env: {} });
        const status = await client.getStatus();
        expect(status?.launcher.version).toBe('2.125.0-canary.1');
      } finally {
        await new Promise<void>((resolve) => {
          controlServer.close(() => resolve());
        });
      }
      // Malformed Marketplace lock fails closed (throws and blocks apply with 409 KB_UPDATE_INCOMPATIBLE).
      const badLockRoot = mkdtempSync(path.join(tmpdir(), 'kb-bad-lock-'));
      try {
        mkdirSync(path.join(badLockRoot, '.kb'), { recursive: true });
        writeFileSync(path.join(badLockRoot, '.kb', 'marketplace.lock'), '{ not valid json');
        expect(() => readMarketplaceV3InstalledPlugins(badLockRoot)).toThrow(/malformed JSON/i);

        // Malformed individual plugin entry also fails closed.
        writeFileSync(
          path.join(badLockRoot, '.kb', 'marketplace.lock'),
          JSON.stringify({
            schema: 'kb.marketplace/3',
            plugins: { '@kb-labs/bad': { enabled: 'yes' } },
          }),
        );
        expect(() => readMarketplaceV3InstalledPlugins(badLockRoot)).toThrow(/invalid enabled flag/i);

        writeFileSync(path.join(badLockRoot, '.kb', 'marketplace.lock'), '{ not valid json');

        const badLockApp = Fastify();
        badLockApp.addHook('onRequest', async (req) => {
          (req as typeof req & { authContext?: AuthContext }).authContext = makeAuthContext();
        });
        await badLockApp.register(createPlatformUpdatesRoutes({
          platformRoot: badLockRoot,
          bootId: 'boot-1',
          authEnabled: true,
          launcherClient: makeStubLauncher(),
          platformConfig: { updates: { checkEnabled: true, indexUrl: catalogUrl, deploymentMode: 'local-managed' } },
          allowlistedMirrors: [new URL(catalogUrl).origin],
          listInstalledExtensions: async () => readMarketplaceV3InstalledPlugins(badLockRoot),
        }));
        catalogBody = {
          digest: 'sha256:bad-lock',
          platforms: [{ version: '2.125.0', channel: 'stable', releaseNotes: 'Patch' }],
        };
        const badApply = await badLockApp.inject({
          method: 'POST',
          url: '/api/v1/admin/platform/updates/apply',
          headers: {
            host: 'localhost:80',
            origin: 'http://localhost',
            cookie: 'kb_access=tok; kb_csrf=c',
            'x-csrf-token': 'c',
          },
          payload: { targetVersion: '2.125.0', channel: 'stable', catalogDigest: 'sha256:bad-lock' },
        });
        expect(badApply.statusCode).toBe(409);
        expect(badApply.json().error.code).toBe('KB_UPDATE_INCOMPATIBLE');
        await badLockApp.close();
      } finally {
        rmSync(badLockRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(installRoot, { recursive: true, force: true });
    }
  });
});
