import { describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import Fastify from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import {
  InMemoryCache,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
import {
  BUILTIN_ROLE_IDS,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createPolicyPDP,
} from '@kb-labs/gateway-auth';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { saveClient } from '@kb-labs/gateway-auth';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { HostRegistry } from '../hosts/registry.js';
import { createWsHandler } from '../hosts/ws-handler.js';
import { registerExecuteRoutes } from '../execute/routes.js';
import { registerProjectRoutes, registerProjectWsRejectionCleanup } from '../project-routing.js';

const TENANT_ID = 'tenant-r52';
const pluginManifest: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@acme/r52-plugin',
  version: '1.0.0',
  display: { name: 'R52 Plugin' },
  rbac: {
    permissions: [{ id: 'inspect', title: 'Inspect', defaultGrant: 'developer' }],
  },
  cli: {
    commands: [
      {
        path: 'r52 inspect',
        describe: 'Inspect',
        handler: './dist/inspect.js',
        requiredPermissions: ['inspect'],
      },
    ],
  },
  rest: {
    routes: [
      {
        method: 'GET',
        path: '/status',
        handler: './dist/status.js',
        requiredPermissions: ['inspect'],
      },
    ],
  },
  ws: {
    basePath: '/v1/ws/plugins/@acme/r52-plugin',
    channels: [
      {
        path: '/events',
        handler: './dist/events.js',
        requiredPermissions: ['inspect'],
      },
    ],
  },
};

function makeCatalog(manifests: readonly { pluginId: string; manifest: ManifestV3 }[]): IEntityRegistry {
  return {
    snapshot: () => ({ manifests, diagnostics: [] }),
  } as unknown as IEntityRegistry;
}

describe('Wave R5-2 routing & host dispatch remediation (R2-H6, R2-H7)', () => {
  it('R2-H6: returns 503 on catalog error and 403 on missing plugin/unmatched WS & SSE surface without degrading to Tier-1', async () => {
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT_ID);
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const securityAudit = new SecurityAuditStore(docs);
    await roles.ensureBuiltInRoles(TENANT_ID);

    const owner = await users.create({
      userId: 'usr-owner-r52-1',
      tenantId: TENANT_ID,
      email: 'owner@r52.test',
      status: 'active',
      isOwner: true,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'system:owner',
      grantedBy: 'system',
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog,
    });
    void securityAudit;

    let throwCatalog = true;
    let manifests: readonly { pluginId: string; manifest: ManifestV3 }[] = [
      { pluginId: '@acme/r52-plugin', manifest: pluginManifest },
    ];

    const wsServer: Server = createHttpServer();
    const app = Fastify({ logger: false, serverFactory: (handler) => { wsServer.on('request', handler); return wsServer; } });
    registerProjectWsRejectionCleanup(app);
    app.addHook('onRequest', async (request) => {
      request.principal = {
        kind: 'human',
        userId: owner.userId,
        tenantId: TENANT_ID,
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        isOwner: true,
      };
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        userId: owner.userId,
        namespaceId: TENANT_ID,
        tier: 'pro',
        permissions: [WILDCARD_PERMISSION],
      };
    });

    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const upstreamWss = new WebSocketServer({ server: upstream });
    upstreamWss.on('connection', (sock) => sock.close(1000));
    await new Promise<void>((r) => { upstream.listen(0, '127.0.0.1', r); });
    const upstreamPort = (upstream.address() as { port: number }).port;

    await registerProjectRoutes(
      app,
      [{ serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' }],
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          headers: {},
          release: () => undefined,
        }),
      },
      5_000,
      { authEnabled: true },
      wsServer,
      {
        pdp,
        internalSecret: 'r52-internal-secret',
        catalog: {
          snapshot: () => {
            if (throwCatalog) {
              throw new Error('catalog offline');
            }
            return { manifests, diagnostics: [] };
          },
        } as unknown as IEntityRegistry,
        users,
        sessions,
      },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (wsServer.address() as { port: number }).port;

    try {
      // 1. Catalog error on HTTP/SSE -> 503
      const res503 = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/status',
      });
      expect(res503.statusCode).toBe(503);

      // 2. Catalog error on WS upgrade -> 503
      const ws503 = await new Promise<number>((resolve, reject) => {
        const client = new WebSocket(
          `ws://127.0.0.1:${port}/api/v1/projects/proj-a/rest/ws/plugins/@acme/r52-plugin/events`,
          { headers: { origin: `http://127.0.0.1:${port}` } },
        );
        client.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        client.once('open', () => reject(new Error('WS should not have opened on 503')));
      });
      expect(ws503).toBe(503);

      // 3. Unmatched route on known plugin -> 403
      throwCatalog = false;
      const resUnmatched = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/unregistered',
      });
      expect(resUnmatched.statusCode).toBe(403);
      expect(resUnmatched.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      // 4. Missing plugin in catalog -> 403
      manifests = [];
      const resMissingPlugin = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/status',
      });
      expect(resMissingPlugin.statusCode).toBe(403);

      // 5. Unmatched WS channel -> 403
      manifests = [{ pluginId: '@acme/r52-plugin', manifest: pluginManifest }];
      const ws403 = await new Promise<number>((resolve, reject) => {
        const client = new WebSocket(
          `ws://127.0.0.1:${port}/api/v1/projects/proj-a/rest/ws/plugins/@acme/r52-plugin/unknown-channel`,
          { headers: { origin: `http://127.0.0.1:${port}` } },
        );
        client.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        client.once('open', () => reject(new Error('WS should not have opened on 403')));
      });
      expect(ws403).toBe(403);

      // 6. Matched plugin route succeeds (200)
      const resOk = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/status',
      });
      expect(resOk.statusCode).toBe(200);

      // 7. Studio plugin i18n locale file: GET allowed at Tier-1 when manifest.studio is declared; POST stays 403
      manifests = [
        {
          pluginId: '@acme/r52-plugin',
          manifest: {
            ...pluginManifest,
            studio: { version: 2, remoteName: 'r52Plugin', pages: [], menus: [] },
          },
        },
      ];
      const localeGetRes = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/locales/en.json',
      });
      expect(localeGetRes.statusCode).toBe(200);

      const localePostRes = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj-a/rest/plugins/@acme/r52-plugin/locales/en.json',
      });
      expect(localePostRes.statusCode).toBe(403);
      expect(localePostRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    } finally {
      upstreamWss.close();
      upstream.closeAllConnections();
      await new Promise<void>((r) => { upstream.close(() => { r(); }); });
      await app.close();
    }
  });

  it('R2-H7: routes project-alpha execution strictly to host-a and fails closed (503) for project-gamma', async () => {
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT_ID);
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    await roles.ensureBuiltInRoles(TENANT_ID);

    const owner = await users.create({
      userId: 'usr-owner-r52-2',
      tenantId: TENANT_ID,
      email: 'owner2@r52.test',
      status: 'active',
      isOwner: true,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: owner.userId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'system:owner',
      grantedBy: 'system',
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog,
    });

    const ns = TENANT_ID;
    globalDispatcher.registerConnection(
      'host-a',
      ns,
      { send: () => undefined },
      ['execution'],
      { projectId: 'project-alpha' },
    );
    globalDispatcher.registerConnection(
      'host-b',
      ns,
      { send: () => undefined },
      ['execution'],
      { projectId: 'project-beta' },
    );
    const callSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ ok: true });

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.principal = {
        kind: 'human',
        userId: owner.userId,
        tenantId: ns,
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        isOwner: true,
      };
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        assurance: 'owner-reauthenticated',
        userId: owner.userId,
        namespaceId: ns,
        tier: 'pro',
        permissions: [PERMISSIONS.PROJECTS_READ, WILDCARD_PERMISSION],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: true,
      pdp,
      getManifests: () => [{ pluginId: '@acme/r52-plugin', manifest: pluginManifest }],
    });
    await app.ready();

    try {
      const alphaRes = await app.inject({
        method: 'POST',
        url: '/api/v1/execute',
        payload: {
          pluginId: '@acme/r52-plugin',
          handlerRef: './dist/inspect.js',
          projectId: 'project-alpha',
          input: {},
        },
      });
      expect(alphaRes.statusCode).toBe(200);
      expect(callSpy).toHaveBeenCalledTimes(1);
      expect(callSpy.mock.calls[0]?.[0]).toBe(ns);
      expect(callSpy.mock.calls[0]?.[1]).toBe('host-a');

      const gammaRes = await app.inject({
        method: 'POST',
        url: '/api/v1/execute',
        payload: {
          pluginId: '@acme/r52-plugin',
          handlerRef: './dist/inspect.js',
          projectId: 'project-gamma',
          input: {},
        },
      });
      expect(gammaRes.statusCode).toBe(503);
      expect(gammaRes.json().error.code).toBe('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE');
      expect(callSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalDispatcher.removeConnection('host-a', ns);
      globalDispatcher.removeConnection('host-b', ns);
      callSpy.mockRestore();
      await app.close();
    }
  });

  it('R3-H5: resolves aliased basePath and isolates GET vs POST requiredPermissions on the same path', async () => {
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    const roles = new RolesStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT_ID);
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const pluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    await roles.ensureBuiltInRoles(TENANT_ID);

    const aliasedManifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/analytics',
      version: '1.0.0',
      display: { name: 'Analytics' },
      rbac: {
        permissions: [
          { id: 'read', title: 'Read analytics', defaultGrant: 'member' },
          { id: 'write', title: 'Write analytics', defaultGrant: 'admin' },
        ],
      },
      rest: {
        basePath: '/v1/plugins/analytics',
        routes: [
          {
            method: 'GET',
            path: '/reports',
            handler: './dist/get-reports.js',
            requiredPermissions: ['read'],
          },
          {
            method: 'POST',
            path: '/reports',
            handler: './dist/post-reports.js',
            requiredPermissions: ['write'],
          },
        ],
      },
    };
    await pluginCatalog.syncInstalledPlugins(TENANT_ID, [
      {
        pluginId: aliasedManifest.id,
        title: aliasedManifest.display?.name,
        version: aliasedManifest.version,
        rbacPermissions: aliasedManifest.rbac?.permissions,
      },
    ]);

    const readerRole = await roles.createRole({
      tenantId: TENANT_ID,
      slug: 'analytics-reader',
      title: 'Analytics Reader',
      scope: 'project',
      permissions: [
        PERMISSIONS.PROJECTS_READ,
        'plugin:@kb-labs/analytics:access',
        'plugin:@kb-labs/analytics:read',
      ],
    });
    const reader = await users.create({
      userId: 'usr-reader-r3h5',
      tenantId: TENANT_ID,
      email: 'reader@r3h5.test',
      status: 'active',
    });
    await projectMemberships.setProjectVisibility(TENANT_ID, 'proj-a', 'private');
    await projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: 'proj-a',
      userId: reader.userId,
      mode: 'explicit',
      updatedBy: reader.userId,
    });
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: 'proj-a',
      userId: reader.userId,
      roleId: readerRole.roleId,
      originType: 'manual',
      grantedBy: 'system',
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      pluginCatalog,
    });

    const upstream = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => { upstream.listen(0, '127.0.0.1', r); });
    const upstreamPort = (upstream.address() as { port: number }).port;

    const app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      request.principal = {
        kind: 'human',
        userId: reader.userId,
        tenantId: TENANT_ID,
        source: 'browser-session',
        assurance: 'browser-operator',
      };
      request.authContext = {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: reader.userId,
        namespaceId: TENANT_ID,
        tier: 'pro',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
    });

    await registerProjectRoutes(
      app,
      [{ serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' }],
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          headers: {},
          release: () => undefined,
        }),
      },
      5_000,
      { authEnabled: true },
      undefined,
      {
        pdp,
        internalSecret: ['r3h5', 'test', 'secret'].join('-'),
        catalog: makeCatalog([{ pluginId: '@kb-labs/analytics', manifest: aliasedManifest }]),
        users,
        sessions,
      },
    );
    await app.ready();

    try {
      // GET /plugins/analytics/reports resolves aliased basePath -> @kb-labs/analytics
      // and requires ONLY read (does NOT inherit POST's write permission!) -> 200
      const getRes = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/proj-a/rest/plugins/analytics/reports',
      });
      expect(getRes.statusCode).toBe(200);

      // POST /plugins/analytics/reports requires write -> 403 KB_AUTH_FORBIDDEN
      const postRes = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/proj-a/rest/plugins/analytics/reports',
      });
      expect(postRes.statusCode).toBe(403);
      expect(postRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((r) => { upstream.close(() => { r(); }); });
      await app.close();
    }
  });

  it('R3-H4: ws-handler ignores hello projectId claims for registered hosts and accepts them only for unregistered tokens', async () => {
    const cache = new InMemoryCache();
    const logger = new NoOpLogger();
    const registry = new HostRegistry(cache);
    const jwtConfig = { secret: 'r3h4-ws-handler-secret-at-least-32-chars!' };
    const ns = 'tenant-r3h4';
    const wsHandler = createWsHandler(cache, jwtConfig, logger, registry);

    const makeFakeSocket = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      return {
        readyState: WebSocket.OPEN,
        send: vi.fn(),
        close: vi.fn(),
        on(event: string, fn: (...args: unknown[]) => void) {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        once(event: string, fn: (...args: unknown[]) => void) {
          const wrapped = (...args: unknown[]) => {
            fn(...args);
          };
          this.on(event, wrapped);
        },
        emit(event: string, ...args: unknown[]) {
          for (const fn of listeners.get(event) ?? []) {
            fn(...args);
          }
        },
      };
    };

    const callSpy = vi.spyOn(globalDispatcher, 'registerConnection');
    try {
      // 1. Registered HostRegistry host with no project constraints ignores hello projectId/projectIds
      const reg = await registry.register({
        name: 'registered-host',
        namespaceId: ns,
        capabilities: ['execution'],
        workspacePaths: [],
        hostType: 'local',
      });
      const sock1 = makeFakeSocket();
      const p1 = wsHandler(sock1 as unknown as WebSocket, {
        headers: { authorization: `Bearer ${reg.machineToken}` },
      });
      sock1.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1.0',
            agentVersion: '1.0.0',
            capabilities: ['execution'],
            projectId: 'proj-spoofed',
            projectIds: ['proj-other'],
          }),
        ),
      );
      await p1;
      expect(callSpy).toHaveBeenLastCalledWith(
        reg.descriptor.hostId,
        ns,
        expect.anything(),
        ['execution'],
        undefined,
      );
      globalDispatcher.removeConnection(reg.descriptor.hostId, ns);

      // 2. Registered AuthStore clientRecord with no project constraints ignores hello claims
      const clientHostId = 'host_client_r3h4';
      await saveClient(cache, {
        clientId: 'clt_r3h4',
        secretHash: 'hash',
        hostId: clientHostId,
        namespaceId: ns,
        tier: 'pro',
        name: 'jwt-host',
        capabilities: ['execution'],
        createdAt: Date.now(),
      });
      const { signAccessToken } = await import('@kb-labs/gateway-auth');
      const jwtToken = (
        await signAccessToken(
          {
            type: 'machine_access',
            hostId: clientHostId,
            namespaceId: ns,
            tier: 'pro',
            permissions: ['host:connect'],
          },
          jwtConfig,
        )
      ).token;
      const sock2 = makeFakeSocket();
      const p2 = wsHandler(sock2 as unknown as WebSocket, {
        headers: { authorization: `Bearer ${jwtToken}` },
      });
      sock2.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1.0',
            agentVersion: '1.0.0',
            capabilities: ['execution'],
            projectId: 'proj-spoofed',
          }),
        ),
      );
      await p2;
      expect(callSpy).toHaveBeenLastCalledWith(
        clientHostId,
        ns,
        expect.anything(),
        ['execution'],
        undefined,
      );
      globalDispatcher.removeConnection(clientHostId, ns);

      // 3. Unregistered static/dev token host accepts validated hello projectId/projectIds only in explicit dev mode
      const devWsHandler = createWsHandler(cache, jwtConfig, logger, registry, {
        allowHelloProjectScope: true,
      });
      const devHostId = 'host_dev_r3h4';
      const devToken = (
        await signAccessToken(
          {
            type: 'machine_access',
            hostId: devHostId,
            namespaceId: ns,
            tier: 'pro',
            permissions: ['host:connect'],
          },
          jwtConfig,
        )
      ).token;
      const sock3 = makeFakeSocket();
      const p3 = devWsHandler(sock3 as unknown as WebSocket, {
        headers: { authorization: `Bearer ${devToken}` },
      });
      sock3.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1.0',
            agentVersion: '1.0.0',
            capabilities: ['execution'],
            projectId: 'proj-dev-1',
            projectIds: ['proj-dev-2', 'proj-dev-1'],
          }),
        ),
      );
      await p3;
      expect(callSpy).toHaveBeenLastCalledWith(
        devHostId,
        ns,
        expect.anything(),
        ['execution'],
        { projectIds: ['proj-dev-1', 'proj-dev-2'] },
      );
      globalDispatcher.removeConnection(devHostId, ns);
    } finally {
      callSpy.mockRestore();
    }
  });
});

void InMemoryCache;
void createInMemoryKVStore;
void UserIdentitiesStore;
void mockServiceTransport;
void makeCatalog;
