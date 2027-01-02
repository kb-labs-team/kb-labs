import { afterEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { AuthConfigSchema, GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import { createAuthMiddleware } from '../auth/middleware.js';
import { createServer } from '../server.js';

const JWT_CONFIG = { secret: 's381-local-perimeter-test-secret-32chars!' };

async function buildLocalMiddlewareApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook(
    'onRequest',
    createAuthMiddleware(new InMemoryCache(), JWT_CONFIG, { authEnabled: false }),
  );
  const echo = async (request: { authContext?: unknown; principal?: unknown }) => ({
    ok: true,
    authContext: request.authContext ?? null,
    principal: request.principal ?? null,
  });
  app.post('/api/v1/execute', echo);
  app.get('/api/v1/workflows/runs', echo);
  app.get('/api/v1/admin/routes', echo);
  app.post('/api/v1/llm/chat/completions', echo);
  app.get('/hosts/host-1', echo);
  app.options('/api/v1/execute', echo);
  app.options('/api/v1/registry/packages', echo);
  app.options('/api/v1/mcp', echo);
  app.options('/mcp', echo);
  app.options('/api/v1/projects/prj_1/mcp', echo);
  app.get('/api/v1/registry/packages', echo);
  await app.ready();
  return app;
}

describe('S-381.9 — local-mode CORS, CSRF provenance, and static proxy header stripping', () => {
  let app: FastifyInstance | undefined;
  let upstream: Server | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await new Promise<void>((resolve) => {
      upstream?.closeAllConnections();
      if (!upstream) {
        resolve();
        return;
      }
      upstream.close(() => resolve());
    });
    upstream = undefined;
  });

  // case: S-381.9
  it('never emits Access-Control-Allow-Origin: * on cross-origin preflight to non-public routes in local mode', async () => {
    app = await buildLocalMiddlewareApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/execute',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'https://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
    expect(res.headers['access-control-allow-headers']).toBeUndefined();
    expect(res.headers['vary']).toBe('Origin');
  });

  // case: S-381.9
  it('echoes split-port local Studio origin on preflight and keeps public registry/MCP preflights working', async () => {
    app = await buildLocalMiddlewareApp();

    const studioOrigins = [
      'http://localhost:3000',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:5173',
      'http://[::1]:3000',
      'http://[::1]:5173',
    ];
    for (const origin of studioOrigins) {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/execute',
        headers: {
          host: '127.0.0.1:4000',
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(res.statusCode, origin).toBe(204);
      expect(res.headers['access-control-allow-origin'], origin).toBe(origin);
      expect(res.headers['vary'], origin).toBe('Origin');
      expect(res.headers['access-control-allow-methods'], origin).toBe('POST');
    }

    const registryRead = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/registry/packages',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'https://consumer.example',
        'access-control-request-method': 'GET',
      },
    });
    expect(registryRead.statusCode).toBe(204);
    expect(registryRead.headers['access-control-allow-origin']).toBe('*');

    const registryWrite = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/registry/packages',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'https://consumer.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(registryWrite.statusCode).toBe(204);
    expect(registryWrite.headers['access-control-allow-origin']).toBeUndefined();

    for (const mcpPath of ['/mcp', '/api/v1/mcp', '/api/v1/projects/prj_1/mcp']) {
      const mcp = await app.inject({
        method: 'OPTIONS',
        url: mcpPath,
        headers: {
          host: '127.0.0.1:4000',
          origin: 'https://studio.example.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type,mcp-session-id',
        },
      });
      expect(mcp.statusCode, mcpPath).toBe(204);
      expect(mcp.headers['access-control-allow-origin'], mcpPath).toBe('*');
    }
  });

  // case: S-381.9
  it('blocks cross-origin browser requests with 403 KB_AUTH_FORBIDDEN across non-public routes in local mode', async () => {
    app = await buildLocalMiddlewareApp();
    const cases: Array<{ method: 'GET' | 'POST'; url: string; headers: Record<string, string> }> = [
      { method: 'POST', url: '/api/v1/execute', headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' } },
      { method: 'POST', url: '/api/v1/execute', headers: { host: '127.0.0.1:4000', 'sec-fetch-site': 'cross-site' } },
      { method: 'GET', url: '/api/v1/workflows/runs', headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' } },
      { method: 'GET', url: '/api/v1/admin/routes', headers: { host: '127.0.0.1:4000', 'sec-fetch-site': 'cross-site' } },
      { method: 'POST', url: '/api/v1/llm/chat/completions', headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' } },
      { method: 'GET', url: '/hosts/host-1', headers: { host: '127.0.0.1:4000', 'sec-fetch-site': 'cross-site' } },
    ];
    for (const entry of cases) {
      const res = await app.inject({
        method: entry.method,
        url: entry.url,
        headers: entry.headers,
        remoteAddress: '127.0.0.1',
      });
      expect(res.statusCode, `${entry.method} ${entry.url}`).toBe(403);
      expect(res.json()).toMatchObject({
        ok: false,
        error: { code: 'KB_AUTH_FORBIDDEN' },
      });
    }

    // Public registry read still works cross-origin, but never receives owner-reauthenticated assurance.
    const pub = await app.inject({
      method: 'GET',
      url: '/api/v1/registry/packages',
      headers: { host: '127.0.0.1:4000', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      remoteAddress: '127.0.0.1',
    });
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({
      authContext: { assurance: 'none' },
      principal: { assurance: 'none' },
    });
  });

  // case: S-381.9
  it('allows loopback CLI, same-origin Studio, and split-port local Studio requests in local mode', async () => {
    app = await buildLocalMiddlewareApp();

    const cli = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { host: '127.0.0.1:4000' },
      remoteAddress: '127.0.0.1',
    });
    expect(cli.statusCode).toBe(200);
    expect(cli.json()).toMatchObject({
      authContext: { assurance: 'owner-reauthenticated' },
      principal: { assurance: 'owner-reauthenticated' },
    });

    const sameOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'http://127.0.0.1:4000',
        'sec-fetch-site': 'same-origin',
      },
      remoteAddress: '127.0.0.1',
    });
    expect(sameOrigin.statusCode).toBe(200);
    expect(sameOrigin.json()).toMatchObject({
      authContext: { source: 'local-studio', assurance: 'owner-reauthenticated' },
      principal: { assurance: 'owner-reauthenticated' },
    });

    const splitPort = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'http://localhost:5173',
        'sec-fetch-site': 'same-site',
      },
      remoteAddress: '127.0.0.1',
    });
    expect(splitPort.statusCode).toBe(200);
    expect(splitPort.json()).toMatchObject({
      authContext: { source: 'local-studio', assurance: 'owner-reauthenticated' },
      principal: { assurance: 'owner-reauthenticated' },
    });
  });

  // case: S-381.9
  it('strips upstream Access-Control-Allow-* headers on static Gateway HTTP proxies', async () => {
    upstream = createHttpServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'GET,POST,DELETE',
        'access-control-allow-headers': 'authorization,x-custom',
        'access-control-expose-headers': 'x-secret',
        'access-control-max-age': '86400',
        'x-upstream-ok': '1',
      });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => {
      upstream!.listen(0, '127.0.0.1', resolve);
    });
    const upstreamPort = (upstream.address() as { port: number }).port;
    const serviceTransport = mockServiceTransport({
      connectionInfo: () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }),
      call: async () => ({ ok: true, statusCode: 200, payload: null }),
      stream: async () => { throw new Error('unused'); },
    });
    app = await createServer(
      GatewayConfigSchema.parse({
        port: 0,
        upstreams: {
          demo: { serviceId: 'demo-service', prefix: '/api/v1/demo', rewritePrefix: '/api/v1' },
        },
        staticTokens: {},
        auth: AuthConfigSchema.parse({ enabled: false }),
      }),
      new InMemoryCache(),
      new NoOpLogger(),
      JWT_CONFIG,
      undefined,
      serviceTransport,
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/demo/ping',
      headers: { host: '127.0.0.1:4000' },
      remoteAddress: '127.0.0.1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-upstream-ok']).toBe('1');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
    expect(res.headers['access-control-allow-headers']).toBeUndefined();
    expect(res.headers['access-control-expose-headers']).toBeUndefined();
    expect(res.headers['access-control-max-age']).toBeUndefined();
  });

  // case: S-381.9
  it('blocks cross-origin GET /mcp even when studioEnabled is true while keeping SPA fallback accessible', async () => {
    app = Fastify({ logger: false });
    app.addHook(
      'onRequest',
      createAuthMiddleware(new InMemoryCache(), JWT_CONFIG, { authEnabled: false, studioEnabled: true }),
    );
    const echo = async (request: { authContext?: unknown; principal?: unknown }) => ({
      ok: true,
      authContext: request.authContext ?? null,
      principal: request.principal ?? null,
    });
    app.get('/mcp', echo);
    app.get('/dashboard', echo);
    await app.ready();

    const mcp = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { host: '127.0.0.1:4000', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      remoteAddress: '127.0.0.1',
    });
    expect(mcp.statusCode).toBe(403);
    expect(mcp.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });

    const spa = await app.inject({
      method: 'GET',
      url: '/dashboard',
      headers: { host: '127.0.0.1:4000', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      remoteAddress: '127.0.0.1',
    });
    expect(spa.statusCode).toBe(200);
    expect(spa.json()).toMatchObject({
      authContext: { assurance: 'none' },
      principal: { assurance: 'none' },
    });
  });

  // case: S-381.9
  it('rejects non-canonical trailing-slash Origin and forwarding headers on same-origin preflight', async () => {
    app = await buildLocalMiddlewareApp();
    const trailingSlash = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/execute',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'http://127.0.0.1:4000/',
        'access-control-request-method': 'POST',
      },
      remoteAddress: '127.0.0.1',
    });
    expect(trailingSlash.statusCode).toBe(204);
    expect(trailingSlash.headers['access-control-allow-origin']).toBeUndefined();
    expect(trailingSlash.headers['vary']).toBe('Origin');

    const forwarded = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/execute',
      headers: {
        host: '127.0.0.1:4000',
        origin: 'http://127.0.0.1:4000',
        'x-forwarded-for': '203.0.113.1',
        'access-control-request-method': 'POST',
      },
      remoteAddress: '127.0.0.1',
    });
    expect(forwarded.statusCode).toBe(204);
    expect(forwarded.headers['access-control-allow-origin']).toBeUndefined();
    expect(forwarded.headers['vary']).toBe('Origin');
  });
});
