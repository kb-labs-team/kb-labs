import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ICache, ILogger } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import {
  MembershipsStore,
  SessionsStore,
  UsersStore,
  createStubPDP,
  createTenantResolver,
  signUserAccessToken,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { attachGatewayWs } from '../ws/gateway-ws.js';
import { createAuthMiddleware } from '../auth/middleware.js';
import { COOKIE_ACCESS } from '../auth/user-cookies.js';
import { registerProjectRoutes, registerProjectWsRejectionCleanup } from '../project-routing.js';

const PROJECT_SERVICES = [{ serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' }];
const JWT_CONFIG: JwtConfig = { secret: 'secured-ws-test-jwt-secret-32-chars!!' };

function waitForUpgradeRejection(client: WebSocket): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket rejection')), 3000);
    client.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      resolve(response.statusCode ?? 0);
    });
    client.once('open', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket unexpectedly upgraded to 101'));
    });
  });
}

function createFrameReader(socket: WebSocket): () => Promise<string> {
  const queued: string[] = [];
  const waiters: Array<(frame: string) => void> = [];
  socket.on('message', (data) => {
    const frame = data.toString();
    const waiter = waiters.shift();
    if (waiter) {
      waiter(frame);
    } else {
      queued.push(frame);
    }
  });
  return () => queued.length > 0
    ? Promise.resolve(queued.shift()!)
    : new Promise((resolve) => { waiters.push(resolve); });
}

describe('secured project WebSocket authentication and Origin guard', () => {
  let app: FastifyInstance | undefined;
  let backend: Server | undefined;
  let backendSockets: WebSocketServer | undefined;

  afterEach(async () => {
    for (const client of backendSockets?.clients ?? []) {
      client.terminate();
    }
    backendSockets?.close();
    await app?.close();
    if (backend) {
      backend.closeAllConnections();
      await new Promise<void>((resolve) => { backend!.close(() => resolve()); });
    }
    app = undefined;
    backend = undefined;
    backendSockets = undefined;
  });

  async function setupSecuredGateway() {
    const seen: Array<{ url: string | undefined; headers: Record<string, string | string[] | undefined> }> = [];
    backend = createServer();
    backendSockets = new WebSocketServer({ server: backend });
    backendSockets.on('connection', (socket, request) => {
      seen.push({ url: request.url, headers: request.headers });
      const projectId = String(request.headers['x-kb-project-id'] ?? 'unknown');
      const sessionId = request.url?.split('/').at(-1)?.split('?')[0];
      socket.send(JSON.stringify({ type: 'connection:ready', projectId }));
      socket.send(JSON.stringify({ type: 'conversation:snapshot', projectId, sessionId }));
    });
    await new Promise<void>((resolve) => { backend!.listen(0, '127.0.0.1', resolve); });
    const backendPort = (backend.address() as { port: number }).port;

    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
    await users.create({
      userId: 'human-1',
      tenantId: 'tenant-1',
      email: 'dev@example.com',
      status: 'active',
    });
    await memberships.addMembership({ userId: 'human-1', tenantId: 'tenant-1', groupId: 'tenant-member' });
    const session = await sessions.createSession({
      userId: 'human-1',
      tenantId: 'tenant-1',
      deviceCtx: {},
    });
    const { token } = await signUserAccessToken({
      userId: 'human-1',
      tenantId: 'tenant-1',
      familyId: session.familyId,
      ttlSec: 900,
    }, JWT_CONFIG);

    const cache: ICache = new InMemoryCache();
    const logger: ILogger = new NoOpLogger();

    app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    registerProjectWsRejectionCleanup(app);
    app.addHook('onRequest', createAuthMiddleware(cache, JWT_CONFIG, {
      authEnabled: true,
      internalSecret: 'secured-ws-internal-secret',
      userAuth: {
        users,
        sessions,
        pdp: createStubPDP({ memberships }),
        tenantResolver: createTenantResolver({ pattern: '{tenant}.example.com' }),
        jwtConfig: JWT_CONFIG,
      },
    }));

    const projectDispatcher = createServer();
    const released = new Map<string, number>();
    const resolveProjectService = vi.fn(async (projectId: string, serviceId: string) => {
      if (serviceId !== 'rest') { return undefined; }
      return {
        baseUrl: `http://127.0.0.1:${backendPort}`,
        pathPrefix: '/rest',
        headers: { 'x-kb-runtime-token': `runtime-${projectId}`, 'x-kb-project-id': projectId },
        release: () => { released.set(projectId, (released.get(projectId) ?? 0) + 1); },
      };
    });

    await registerProjectRoutes(
      app,
      PROJECT_SERVICES,
      { resolveProjectService },
      30_000,
      { authEnabled: true },
      projectDispatcher,
    );
    await app.ready();
    attachGatewayWs(app.server, cache, JWT_CONFIG, logger, undefined, [], projectDispatcher, {
      authEnabled: true,
      userAuth: {
        users,
        sessions,
        pdp: createStubPDP({ memberships }),
        tenantResolver: createTenantResolver({ pattern: '{tenant}.example.com' }),
        bootstrapTenantId: 'tenant-1',
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP listener address');
    }

    return {
      wsUrl: `ws://127.0.0.1:${address.port}`,
      origin: `http://127.0.0.1:${address.port}`,
      sessionCookie: `${COOKIE_ACCESS}=${token}`,
      seen,
      released,
      resolveProjectService,
    };
  }

  // case: S-337.4
  it('rejects unauthenticated and untrusted-Origin upgrades with 401/403 before runtime resolution, then upgrades same-origin session cookies', async () => {
    const { wsUrl, origin, sessionCookie, seen, released, resolveProjectService } = await setupSecuredGateway();
    const path = `${wsUrl}/api/v1/projects/prj_a/rest/ws/plugins/agents/session/session-a`;

    // 1. No session cookie -> 401 before resolving project runtime.
    const unauth = new WebSocket(path, { origin });
    unauth.on('error', () => undefined);
    expect(await waitForUpgradeRejection(unauth)).toBe(401);
    expect(resolveProjectService).not.toHaveBeenCalled();

    // 2. Valid session cookie + untrusted Origin -> 403 before resolving project runtime.
    const hostile = new WebSocket(path, {
      origin: 'https://untrusted.example',
      headers: { cookie: sessionCookie },
    });
    hostile.on('error', () => undefined);
    expect(await waitForUpgradeRejection(hostile)).toBe(403);
    expect(resolveProjectService).not.toHaveBeenCalled();

    // 3. Valid session cookie + missing Origin -> 403 before resolving project runtime.
    const noOrigin = new WebSocket(path, {
      headers: { cookie: sessionCookie },
    });
    noOrigin.on('error', () => undefined);
    expect(await waitForUpgradeRejection(noOrigin)).toBe(403);
    expect(resolveProjectService).not.toHaveBeenCalled();

    // 4. Valid session cookie + same-origin Origin -> 101 upgrade succeeds with user identity forwarded.
    const allowed = new WebSocket(path, {
      origin,
      headers: { cookie: sessionCookie },
    });
    allowed.on('error', () => undefined);
    const nextFrame = createFrameReader(allowed);
    await new Promise<void>((resolve, reject) => {
      allowed.once('open', resolve);
      allowed.once('error', reject);
    });
    expect(JSON.parse(await nextFrame())).toEqual({ type: 'connection:ready', projectId: 'prj_a' });
    expect(JSON.parse(await nextFrame())).toEqual({
      type: 'conversation:snapshot',
      projectId: 'prj_a',
      sessionId: 'session-a',
    });
    expect(resolveProjectService).toHaveBeenCalledWith('prj_a', 'rest');
    expect(seen[0]?.headers['x-kb-auth-user-id']).toBe('human-1');
    expect(seen[0]?.headers.cookie).toBeUndefined();
    expect(seen[0]?.headers.origin).toBeUndefined();

    allowed.close(1000);
    await new Promise<void>((resolve) => { allowed.once('close', () => resolve()); });
    await vi.waitFor(() => expect(released.get('prj_a')).toBe(1));
  });

  // case: S-337.4
  it('rejects unauthenticated and unauthorized upgrades to /api/v1/projects/:id/ws before HTTP 101', async () => {
    const { wsUrl, origin, resolveProjectService } = await setupSecuredGateway();
    const path = `${wsUrl}/api/v1/projects/prj_a/ws`;

    const unauth = new WebSocket(path, { origin });
    unauth.on('error', () => undefined);
    expect(await waitForUpgradeRejection(unauth)).toBe(401);
    expect(resolveProjectService).not.toHaveBeenCalled();

    const invalidBearer = new WebSocket(path, {
      origin,
      headers: { authorization: 'Bearer unauthorized-readonly-token' },
    });
    invalidBearer.on('error', () => undefined);
    expect([401, 403]).toContain(await waitForUpgradeRejection(invalidBearer));
    expect(resolveProjectService).not.toHaveBeenCalled();
  });
});
