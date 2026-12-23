import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import { createNormalizedExecutionBackend } from '@kb-labs/plugin-execution-factory/construct';
import type {
  EventStreamInput,
  ManifestV3,
  PluginContextDescriptor,
  WSInputReference,
} from '@kb-labs/plugin-contracts';
import type { ExecutionBackend, ExecutionRequest } from '../src/types.js';
import { mountRoutes } from '../src/http/route-mounter.js';
import { mountEventStreams } from '../src/sse/channel-mounter.js';
import { mountWebSocketChannels } from '../src/ws/channel-mounter.js';
import {
  decodeVerifiedForwardedHeaders,
  evaluatePluginSurfaceAccess,
  resolvePluginExecutionCaller,
  type StreamRevocationEvent,
} from '../src/caller-authz.js';

function createMockBackend(
  customImpl?: (req: ExecutionRequest) => Promise<{ ok: true; data: unknown; executionTimeMs: number }>,
) {
  const requests: ExecutionRequest[] = [];
  const backend: ExecutionBackend = createNormalizedExecutionBackend(
    {
      async execute(req: ExecutionRequest) {
        requests.push(req);
        if (customImpl) {
          return customImpl(req);
        }
        return { ok: true, data: { ok: true }, executionTimeMs: 1 };
      },
      async health() {
        return { healthy: true, backend: 'in-process', executionMode: 'in-process' };
      },
      async stats() {
        return {
          totalExecutions: requests.length,
          successCount: requests.length,
          errorCount: 0,
          avgExecutionTimeMs: 1,
        };
      },
      async shutdown() {},
    },
    new NoOpLogger(),
    'in-process',
  );
  return { backend, requests };
}

function createHostPlatform(eventBus?: IPlatformAdapters['eventBus']) {
  return {
    eventBus,
    setAdapter: vi.fn(),
  } as unknown as IPlatformAdapters & { setAdapter(key: string, instance: unknown): void };
}

const DEMO_PLAIN_MANIFEST: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/demo-plain',
  version: '1.0.0',
  rest: {
    routes: [
      { method: 'GET', path: '/items', handler: './rest/items.js#default' },
      { method: 'POST', path: '/items', handler: './rest/create.js#default' },
    ],
  },
  sse: {
    streams: [{ path: '/events', handler: './sse/events.js#default', keepAliveMs: 60_000 }],
  },
  ws: {
    channels: [{ path: '/live', handler: './ws/live.js#default' }],
  },
};

const RELEASE_PRO_MANIFEST: ManifestV3 = {
  schema: 'kb.plugin/3',
  id: '@acme/release-pro',
  version: '2.0.0',
  rbac: {
    permissions: [
      { id: 'approve-prod', title: 'Approve Production', defaultGrant: 'admin' },
      { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
    ],
  },
  rest: {
    routes: [
      { method: 'POST', path: '/publish', handler: './rest/publish.js#default' },
      {
        method: 'POST',
        path: '/approve',
        handler: './rest/approve.js#default',
        requiredPermissions: ['approve-prod'],
      },
    ],
  },
  sse: {
    streams: [
      {
        path: '/events/prod-approvals',
        handler: './sse/approvals.js#default',
        requiredPermissions: ['approve-prod'],
        keepAliveMs: 60_000,
      },
    ],
  },
  ws: {
    channels: [
      {
        path: '/ws/release-control',
        handler: './ws/release.js#default',
        requiredPermissions: ['force-push'],
      },
    ],
  },
};

describe('Plugin Execution RBAC Perimeter, Caller Descriptor, and Live Stream Revocation', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  // case: S-403.3
  it('constructs PluginCallerDescriptor from verified x-kb-auth-* headers and strips internal headers case-insensitively', async () => {
    const server = Fastify();
    servers.push(server);
    const { backend, requests } = createMockBackend();
    const internalSecret = 'wave4-mounter-internal-secret';

    await mountRoutes(server, RELEASE_PRO_MANIFEST, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/api/release-pro',
      securedMode: true,
      internalSecret,
    });

    // Spoofed x-kb-auth-permissions without valid x-internal-secret is rejected (401)
    const spoofed = await server.inject({
      method: 'POST',
      url: '/api/release-pro/publish',
      headers: {
        'x-internal-secret': 'wrong-secret',
        'x-kb-auth-type': 'user',
        'x-kb-auth-user-id': 'usr_alice',
        'x-kb-auth-namespace-id': 'acme',
        'x-kb-auth-permissions': '["*"]',
      },
      payload: { force: false },
    });
    expect(spoofed.statusCode).toBe(401);
    expect(requests).toHaveLength(0);

    // Verified forwarded identity with PAT tokenId, assurance, and policyRevision
    const allowed = await server.inject({
      method: 'POST',
      url: '/api/release-pro/publish',
      headers: {
        'X-Internal-Secret': internalSecret,
        'x-kb-auth-type': 'user',
        'x-kb-auth-source': 'api-token',
        'x-kb-auth-assurance': 'none',
        'x-kb-auth-user-id': 'usr_dana',
        'x-kb-auth-token-id': 'pat_dana_1',
        'x-kb-auth-namespace-id': 'acme',
        'x-kb-auth-project-id': 'project-alpha',
        'x-kb-auth-policy-revision': '14',
        'x-kb-auth-permissions': JSON.stringify([
          'plugin:@acme/release-pro:access',
          'plugin:@acme/release-pro:force-push',
        ]),
        'x-custom-client': 'kept-value',
      },
      payload: { force: true },
    });
    expect(allowed.statusCode).toBe(200);
    expect(requests).toHaveLength(1);

    const descriptor = requests[0]!.descriptor;
    expect(descriptor.userId).toBe('usr_dana');
    expect(descriptor.caller).toEqual({
      authenticated: true,
      principalId: 'pat_dana_1',
      principalType: 'pat',
      source: 'api-token',
      assurance: 'none',
      tenantId: 'acme',
      projectId: 'project-alpha',
      userId: 'usr_dana',
      policyRevision: 14,
      permissions: [
        'plugin:@acme/release-pro:access',
        'plugin:@acme/release-pro:force-push',
      ],
    });
    expect(descriptor.hostContext.host).toBe('rest');
    if (descriptor.hostContext.host === 'rest') {
      expect(descriptor.hostContext.headers?.['x-custom-client']).toBe('kept-value');
      expect(descriptor.hostContext.headers?.['x-internal-secret']).toBeUndefined();
      expect(
        Object.keys(descriptor.hostContext.headers ?? {}).some((key) =>
          key.toLowerCase().startsWith('x-kb-auth-'),
        ),
      ).toBe(false);
    }
  });

  // case: S-403.5
  it('grants wildcard "*" in default local mode and enforces localSimulatePermissions when configured', async () => {
    const server = Fastify();
    servers.push(server);
    const { backend, requests } = createMockBackend();

    await mountRoutes(server, RELEASE_PRO_MANIFEST, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/local',
      securedMode: false,
    });

    const localOk = await server.inject({
      method: 'POST',
      url: '/local/approve',
      payload: {},
    });
    expect(localOk.statusCode).toBe(200);
    expect(requests[0]?.descriptor.caller).toMatchObject({
      authenticated: true,
      principalType: 'local',
      permissions: ['*'],
    });

    const simulatedServer = Fastify();
    servers.push(simulatedServer);
    const { backend: simBackend, requests: simRequests } = createMockBackend();

    await mountRoutes(simulatedServer, RELEASE_PRO_MANIFEST, {
      backend: simBackend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/sim',
      securedMode: false,
      localSimulatePermissions: ['plugin:@acme/release-pro:access'],
    });

    const publishRes = await simulatedServer.inject({
      method: 'POST',
      url: '/sim/publish',
      payload: { force: false },
    });
    expect(publishRes.statusCode).toBe(200);
    expect(simRequests[0]?.descriptor.caller?.permissions).toEqual([
      'plugin:@acme/release-pro:access',
    ]);

    const deniedApprove = await simulatedServer.inject({
      method: 'POST',
      url: '/sim/approve',
      payload: {},
    });
    expect(deniedApprove.statusCode).toBe(403);
    expect(deniedApprove.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@acme/release-pro:approve-prod' },
      },
    });
    expect(simRequests).toHaveLength(1);
  });

  // case: S-402.3
  it('enforces Tier-1 plugin:<id>:access across REST, SSE (200), and WebSocket (101 vs HTTP 403) and closes live streams on revocation', async () => {
    const server = Fastify();
    servers.push(server);

    const activePermsByProject = new Map<string, string[]>([
      ['project-alpha', ['plugin:@kb-labs/demo-plain:access', 'workflows:write']],
      ['project-beta', ['workflows:write']],
    ]);
    const revocationListeners = new Set<(event?: StreamRevocationEvent) => void>();

    const { backend, requests } = createMockBackend(async (req) => {
      const input = req.input as EventStreamInput | WSInputReference | undefined;
      if (input && typeof input === 'object' && 'event' in input && input.event === 'connect' && 'sender' in input) {
        input.sender?.send('ready', { ok: true });
      }
      return { ok: true, data: { greeted: true }, executionTimeMs: 1 };
    });

    const resolveIdentity = (req: { headers: Record<string, string | string[] | undefined> }) => {
      const projectId = typeof req.headers['x-project'] === 'string' ? req.headers['x-project'] : undefined;
      if (!projectId) {
        return undefined;
      }
      return {
        tenantId: 'acme',
        projectId,
        userId: 'dev-alice',
        principalId: 'dev-alice',
        principalType: 'user' as const,
        source: 'browser-session',
        assurance: 'browser-operator' as const,
        policyRevision: 1,
        mode: 'secured' as const,
        securedMode: true,
        enforcePluginRbac: true,
        permissions: activePermsByProject.get(projectId) ?? [],
      };
    };

    const streamAuthorizer = (ctx: { projectId?: string }) => ({
      permissions: activePermsByProject.get(ctx.projectId ?? '') ?? [],
    });

    const onRevocationSubscribe = (listener: (event?: StreamRevocationEvent) => void) => {
      revocationListeners.add(listener);
      return () => {
        revocationListeners.delete(listener);
      };
    };

    await mountRoutes(server, DEMO_PLAIN_MANIFEST, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/rest',
      securedMode: true,
      resolveIdentity,
    });
    await mountEventStreams(server, DEMO_PLAIN_MANIFEST, {
      backend,
      logger: new NoOpLogger(),
      serviceId: 'rest',
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/sse',
      securedMode: true,
      resolveIdentity,
      streamAuthorizer,
      onRevocationSubscribe,
      revocationSweepIntervalMs: 100,
    });
    await mountWebSocketChannels(server, DEMO_PLAIN_MANIFEST, {
      backend,
      hostPlatform: createHostPlatform(),
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '/ws',
      securedMode: true,
      resolveIdentity,
      streamAuthorizer,
      onRevocationSubscribe,
      revocationSweepIntervalMs: 100,
    });

    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = address.replace(/^http/, 'ws');

    // Negative checks on project-beta: REST GET, REST POST, SSE, and WS upgrade all fail 403 before handler execution
    for (const method of ['GET', 'POST'] as const) {
      const deniedRest = await server.inject({
        method,
        url: '/rest/items',
        headers: { 'x-project': 'project-beta' },
        ...(method === 'POST' ? { payload: { name: 'item' } } : {}),
      });
      expect(deniedRest.statusCode).toBe(403);
      expect(deniedRest.json()).toMatchObject({
        ok: false,
        error: {
          code: 'KB_AUTH_FORBIDDEN',
          details: { permission: 'plugin:@kb-labs/demo-plain:access' },
        },
      });
    }

    const deniedSse = await server.inject({
      method: 'GET',
      url: '/sse/events',
      headers: { 'x-project': 'project-beta' },
    });
    expect(deniedSse.statusCode).toBe(403);
    expect(deniedSse.json()).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });

    const deniedWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws/live`, {
        headers: { 'x-project': 'project-beta' },
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected WebSocket upgrade on project-beta to be rejected with HTTP 403'));
      });
      ws.once('error', () => {});
    });
    expect(deniedWsStatus).toBe(403);
    expect(requests).toHaveLength(0);

    // Positive controls on project-alpha: REST (200), SSE (200), and WS (101)
    const okGet = await server.inject({
      method: 'GET',
      url: '/rest/items',
      headers: { 'x-project': 'project-alpha' },
    });
    expect(okGet.statusCode).toBe(200);

    const okPost = await server.inject({
      method: 'POST',
      url: '/rest/items',
      headers: { 'x-project': 'project-alpha' },
      payload: { name: 'allowed' },
    });
    expect(okPost.statusCode).toBe(200);

    // Open live SSE (200) and WS (101) on project-alpha
    const sseRes = await fetch(`${address}/sse/events`, {
      headers: { 'x-project': 'project-alpha' },
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const firstChunk = await sseReader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('connected');

    const liveWs = new WebSocket(`${wsBase}/ws/live`, {
      headers: { 'x-project': 'project-alpha' },
    });
    await new Promise<void>((resolve, reject) => {
      liveWs.once('open', () => resolve());
      liveWs.once('error', reject);
    });

    const wsClosedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      liveWs.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    const sseEndedPromise = (async () => {
      const chunks: string[] = [];
      for (;;) {
        const next = await sseReader.read();
        if (next.done) {
          break;
        }
        chunks.push(new TextDecoder().decode(next.value));
      }
      return chunks.join('');
    })();

    // Revoke plugin:@kb-labs/demo-plain:access on project-alpha while both streams are open
    const revokeAt = Date.now();
    activePermsByProject.set('project-alpha', ['workflows:write']);
    for (const listener of revocationListeners) {
      listener({ tenantId: 'acme', projectId: 'project-alpha', policyRevision: 2 });
    }

    const [wsClosed, sseTail] = await Promise.all([wsClosedPromise, sseEndedPromise]);
    const elapsedMs = Date.now() - revokeAt;
    expect(elapsedMs).toBeLessThanOrEqual(1000);
    expect(wsClosed.code).toBe(4403);
    expect(sseTail).toContain('KB_AUTH_FORBIDDEN');
  });

  // case: S-403.6
  // case: S-399.6
  it('enforces Tier-2 capability gates on SSE and WS and closes open streams within <= 1s on granular capability revocation even without eventBus', async () => {
    const server = Fastify();
    servers.push(server);

    let danaPermissions = [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ];
    const alicePermissions = ['plugin:@acme/release-pro:access'];

    const { backend, requests } = createMockBackend();

    const resolveIdentity = (req: { headers: Record<string, string | string[] | undefined> }) => {
      const user = req.headers['x-user'];
      if (user === 'alice') {
        return {
          tenantId: 'acme',
          projectId: 'project-alpha',
          userId: 'dev-alice',
          policyRevision: 1,
          mode: 'secured' as const,
          securedMode: true,
          enforcePluginRbac: true,
          permissions: alicePermissions,
        };
      }
      if (user === 'dana') {
        return {
          tenantId: 'acme',
          projectId: 'project-alpha',
          userId: 'lead-dana',
          policyRevision: 1,
          mode: 'secured' as const,
          securedMode: true,
          enforcePluginRbac: true,
          permissions: danaPermissions,
        };
      }
      return undefined;
    };

    await mountRoutes(server, RELEASE_PRO_MANIFEST, {
      backend,
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      securedMode: true,
      resolveIdentity,
    });
    await mountEventStreams(server, RELEASE_PRO_MANIFEST, {
      backend,
      logger: new NoOpLogger(),
      serviceId: 'rest',
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      securedMode: true,
      resolveIdentity,
      // No eventBus or onRevocationSubscribe — exercises bounded <= 1s authoritative sweep (S-399.6)
      streamAuthorizer: () => ({ permissions: danaPermissions }),
      revocationSweepIntervalMs: 80,
    });
    await mountWebSocketChannels(server, RELEASE_PRO_MANIFEST, {
      backend,
      hostPlatform: createHostPlatform(),
      pluginRoot: '/tmp/plugin',
      workspaceRoot: '/tmp/workspace',
      basePath: '',
      securedMode: true,
      resolveIdentity,
      streamAuthorizer: () => ({ permissions: danaPermissions }),
      revocationSweepIntervalMs: 80,
    });

    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = address.replace(/^http/, 'ws');

    // dev-alice can still hit ordinary /publish (only Tier-1 access required)
    const alicePublish = await server.inject({
      method: 'POST',
      url: '/publish',
      headers: { 'x-user': 'alice' },
      payload: { force: false },
    });
    expect(alicePublish.statusCode).toBe(200);

    // dev-alice is denied on capability-gated SSE (/events/prod-approvals) and WS (/ws/release-control)
    const aliceSse = await server.inject({
      method: 'GET',
      url: '/events/prod-approvals',
      headers: { 'x-user': 'alice' },
    });
    expect(aliceSse.statusCode).toBe(403);
    expect(aliceSse.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@acme/release-pro:approve-prod' },
      },
    });

    const aliceWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws/release-control`, {
        headers: { 'x-user': 'alice' },
      });
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected dev-alice WS upgrade to fail with 403'));
      });
      ws.once('error', () => {});
    });
    expect(aliceWsStatus).toBe(403);

    // lead-dana connects to /ws/release-control (101)
    const danaWs = new WebSocket(`${wsBase}/ws/release-control`, {
      headers: { 'x-user': 'dana' },
    });
    await new Promise<void>((resolve, reject) => {
      danaWs.once('open', () => resolve());
      danaWs.once('error', reject);
    });

    const wsDescriptor = requests.find((r) => r.descriptor.hostType === 'ws')?.descriptor as
      | PluginContextDescriptor
      | undefined;
    expect(wsDescriptor?.caller).toMatchObject({
      authenticated: true,
      userId: 'lead-dana',
      permissions: expect.arrayContaining([
        'plugin:@acme/release-pro:access',
        'plugin:@acme/release-pro:force-push',
      ]),
    });

    const danaWsClosed = new Promise<number>((resolve) => {
      danaWs.once('close', (code) => resolve(code));
    });

    // Revoke ONLY force-push from lead-dana while retaining base plugin:@acme/release-pro:access (with eventBus silent!)
    const revokedAt = Date.now();
    danaPermissions = [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
    ];

    const closeCode = await danaWsClosed;
    expect(Date.now() - revokedAt).toBeLessThanOrEqual(1000);
    expect(closeCode).toBe(4403);

    // Base plugin access for lead-dana remains intact
    const danaBaseRoute = await server.inject({
      method: 'POST',
      url: '/publish',
      headers: { 'x-user': 'dana' },
      payload: { force: false },
    });
    expect(danaBaseRoute.statusCode).toBe(200);
  });

  // case: S-403.5
  it('preserves explicit forwarded local permissions (including empty []) without promoting to wildcard', () => {
    const baseHeaders = {
      'x-internal-secret': 'shared-secret',
      'x-kb-auth-type': 'machine',
      'x-kb-auth-user-id': 'local-admin',
      'x-kb-auth-namespace-id': 'local',
      'x-kb-auth-project-id': 'project-local',
    };

    const emptyDecoded = decodeVerifiedForwardedHeaders(
      { ...baseHeaders, 'x-kb-auth-permissions': '[]' },
      'shared-secret',
    );
    expect(emptyDecoded.kind).toBe('identity');
    if (emptyDecoded.kind !== 'identity') {
      throw new Error('Expected decoded identity');
    }
    expect(emptyDecoded.identity.permissions).toEqual([]);
    expect(emptyDecoded.identity.mode).toBe('local');
    expect(emptyDecoded.identity.enforcePluginRbac).toBe(true);
    expect(emptyDecoded.identity.localSimulatePermissions).toEqual([]);

    const emptyCaller = resolvePluginExecutionCaller(
      {
        pluginId: '@acme/release-pro',
        requestHeaders: { ...baseHeaders, 'x-kb-auth-permissions': '[]' },
        internalSecret: 'shared-secret',
        securedMode: false,
      },
      'corr-empty',
    );
    expect(emptyCaller.ok).toBe(true);
    if (!emptyCaller.ok) {
      throw new Error('Expected ok resolution');
    }
    expect(emptyCaller.effectivePermissions).toEqual([]);
    expect(emptyCaller.enforceTier1Access).toBe(true);
    expect(emptyCaller.enforceTier2Capabilities).toBe(true);
    const emptyDecision = evaluatePluginSurfaceAccess({
      pluginId: '@acme/release-pro',
      surface: { requiredPermissions: ['approve-prod'] },
      effectivePermissions: emptyCaller.effectivePermissions,
      enforceTier1Access: emptyCaller.enforceTier1Access,
      enforceTier2Capabilities: emptyCaller.enforceTier2Capabilities,
      correlationId: 'corr-empty',
    });
    expect(emptyDecision.allowed).toBe(false);
    if (!emptyDecision.allowed) {
      expect(emptyDecision.statusCode).toBe(403);
    }

    const restrictedDecoded = decodeVerifiedForwardedHeaders(
      {
        ...baseHeaders,
        'x-kb-auth-permissions': JSON.stringify(['plugin:@acme/release-pro:access']),
      },
      'shared-secret',
    );
    expect(restrictedDecoded.kind).toBe('identity');
    if (restrictedDecoded.kind !== 'identity') {
      throw new Error('Expected restricted identity');
    }
    expect(restrictedDecoded.identity.enforcePluginRbac).toBe(true);
    expect(restrictedDecoded.identity.localSimulatePermissions).toEqual([
      'plugin:@acme/release-pro:access',
    ]);

    const unrestrictedDecoded = decodeVerifiedForwardedHeaders(
      { ...baseHeaders, 'x-kb-auth-permissions': JSON.stringify(['*']) },
      'shared-secret',
    );
    expect(unrestrictedDecoded.kind).toBe('identity');
    if (unrestrictedDecoded.kind !== 'identity') {
      throw new Error('Expected unrestricted identity');
    }
    expect(unrestrictedDecoded.identity.permissions).toEqual(['*']);
    expect(unrestrictedDecoded.identity.enforcePluginRbac).toBe(false);
    expect(unrestrictedDecoded.identity.localSimulatePermissions).toBeUndefined();
  });
});
