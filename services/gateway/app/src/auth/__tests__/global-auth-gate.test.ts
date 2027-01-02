import { afterEach, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import type { ManifestV3, ProjectServiceDeclaration } from '@kb-labs/plugin-contracts';
import { signAccessToken } from '@kb-labs/gateway-auth';
import { AuthConfigSchema, GatewayConfigSchema, readForwardedIdentity, type GatewayConfig } from '@kb-labs/gateway-contracts';
import { createAuthMiddleware, isDeclaredWebhookRoute, isPlatformPublicRoute } from '../middleware.js';
import { createServer } from '../../server.js';
import { HostRegistry } from '../../hosts/registry.js';
import type { ProjectRouting } from '../../project-routing.js';

const cache = () => new InMemoryCache();

describe('Gateway global auth gate', () => {
  let app: FastifyInstance | undefined;
  let upstream: Server | undefined;
  let previousInternalSecret: string | undefined;
  let lastUpstreamHeaders: import('node:http').IncomingHttpHeaders | undefined;
  let lastUpstreamUrl: string | undefined;
  let lastUpstreamIdentityKind: string | undefined;
  afterEach(async () => {
    await app?.close();
    await new Promise<void>((resolve) => {
      upstream?.closeAllConnections();
      if (!upstream) { resolve(); return; }
      upstream.close(() => resolve());
    });
    app = undefined;
    upstream = undefined;
    if (previousInternalSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
    else { process.env.GATEWAY_INTERNAL_SECRET = previousInternalSecret; }
    previousInternalSecret = undefined;
    lastUpstreamHeaders = undefined;
    lastUpstreamUrl = undefined;
    lastUpstreamIdentityKind = undefined;
  });

  // case: S-338.9
  it('proxies only anonymous Registry catalog reads and keeps writes behind Gateway auth', async () => {
    const seen: Array<{ method: string; url: string; authorization?: string; identity: string }> = [];
    upstream = createHttpServer((request, response) => {
      seen.push({
        method: request.method ?? '',
        url: request.url ?? '',
        authorization: request.headers.authorization as string | undefined,
        identity: readForwardedIdentity(request.headers, 'gateway-internal-secret').kind,
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ packages: [{ handle: 'acme', name: 'adapter', visibility: 'public' }] }));
    });
    await new Promise<void>((resolve) => { upstream!.listen(0, '127.0.0.1', resolve); });
    const upstreamPort = (upstream.address() as { port: number }).port;
    previousInternalSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = 'gateway-internal-secret';

    const logger = new NoOpLogger();
    const serviceTransport = mockServiceTransport({
      connectionInfo: () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }),
      call: async () => ({ ok: true, statusCode: 200, payload: null }),
      stream: async () => { throw new Error('unused'); },
    });
    app = await createServer(
      GatewayConfigSchema.parse({
        port: 0,
        upstreams: { registry: { serviceId: 'marketplace-registry', prefix: '/api/v1/registry', rewritePrefix: '/api/v1' } },
        staticTokens: {},
        auth: AuthConfigSchema.parse({ enabled: true }),
      }),
      cache(),
      logger,
      { secret: 'test-secret-at-least-32-chars-long!' },
      undefined,
      serviceTransport,
    );

    const catalog = await app.inject({ method: 'GET', url: '/api/v1/registry/packages?q=adapter' });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toMatchObject({ packages: [{ visibility: 'public' }] });
    const detail = await app.inject({ method: 'GET', url: '/api/v1/registry/packages/acme/adapter' });
    expect(detail.statusCode).toBe(200);
    expect(seen).toEqual([
      { method: 'GET', url: '/api/v1/packages?q=adapter', identity: 'service' },
      { method: 'GET', url: '/api/v1/packages/acme/adapter', identity: 'service' },
    ]);
    expect(seen.every((request) => request.authorization === undefined)).toBe(true);

    const publish = await app.inject({ method: 'POST', url: '/api/v1/registry/packages/acme/adapter/publish' });
    expect(publish.statusCode).toBe(401);
    expect(publish.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    expect(seen).toHaveLength(2);
  });

  // case: S-142.2, S-142.3
  it('returns the registered host descriptors and preserves canonical failures', async () => {
    const hostCache = new InMemoryCache();
    const registry = new HostRegistry(hostCache);
    const { descriptor } = await registry.register({ name: 'test-machine', namespaceId: 'tenant-1', capabilities: ['filesystem'], workspacePaths: [] });
    const config: GatewayConfig = { port: 0, upstreams: {}, staticTokens: {}, auth: AuthConfigSchema.parse({ enabled: true }) };
    const logger = new NoOpLogger();
    const transport = mockServiceTransport({
      connectionInfo: () => ({ baseUrl: 'http://127.0.0.1:1' }),
    });
    const jwt = { secret: randomBytes(32).toString('hex') };
    app = await createServer(config, hostCache, logger, jwt, registry, transport);
    const { token } = await signAccessToken({ hostId: 'member-1', namespaceId: 'tenant-1', tier: 'pro', type: 'machine_access', permissions: [] }, jwt);
    const headers = { authorization: `Bearer ${token}` };
    const detail = await app.inject({ method: 'GET', url: `/hosts/${descriptor.hostId}`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ ok: true, data: { hostId: descriptor.hostId, name: 'test-machine', namespaceId: 'tenant-1', capabilities: ['filesystem'], status: 'offline', lastSeen: expect.any(Number) } });
    const list = await app.inject({ method: 'GET', url: '/hosts', headers });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ ok: true, data: { hosts: [{ hostId: descriptor.hostId, name: 'test-machine', namespaceId: 'tenant-1', capabilities: ['filesystem'], status: 'offline', lastSeen: expect.any(Number) }] } });
    const spec = await app.inject({ method: 'GET', url: '/openapi.json', headers });
    expect(spec.statusCode).toBe(200);
    const paths = spec.json().paths;
    expect(paths['/hosts/{hostId}'].get.responses['200'].content['application/json'].schema.properties.hostId).toBeDefined();
    expect(paths['/hosts'].get.responses['200'].content['application/json'].schema.properties.hosts).toBeDefined();
    const anonymous = await app.inject({ method: 'GET', url: `/hosts/${descriptor.hostId}` });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    const missing = await app.inject({ method: 'GET', url: '/hosts/missing-host', headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });
  });

  // case: S-323.1
  it('enumerates gateway routes and proxies anonymous Registry reads with trusted headers only', async () => {
    let upstreamHits = 0;
    upstream = createHttpServer((request, response) => {
      upstreamHits += 1;
      lastUpstreamHeaders = request.headers;
      lastUpstreamUrl = request.url;
      lastUpstreamIdentityKind = readForwardedIdentity(request.headers, 'gateway-internal-secret').kind;
      if (request.url === '/api/v1/internal/adapter-call') {
        const secretWasForwarded = request.headers['x-internal-secret'] === 'gateway-internal-secret';
        response.writeHead(secretWasForwarded ? 200 : 403, { 'content-type': 'application/json' });
        response.end(secretWasForwarded ? '{"ok":true}' : JSON.stringify({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: 'internal.adapter-call' },
            correlationId: 'route-auth-test',
          }),
        }));
        return;
      }
      if (lastUpstreamIdentityKind !== 'service' && lastUpstreamIdentityKind !== 'identity') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end('{"error":"gateway identity required"}');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, path: request.url }));
    });
    await new Promise<void>((resolve) => { upstream!.listen(0, '127.0.0.1', resolve); });
    const upstreamPort = (upstream.address() as { port: number }).port;
    const routeInventory: Array<{ method: string | string[]; url: string }> = [];
    previousInternalSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = 'gateway-internal-secret';
    let projectResolutions = 0;
    const projectRouting: ProjectRouting = {
      status: () => ({ limit: 1, active: 0, runtimes: [] }),
      acquire: async () => {
        projectResolutions += 1;
        return { host: '127.0.0.1', port: upstreamPort, headers: {}, release: () => undefined };
      },
    };
    const config: GatewayConfig = {
      port: 0,
      upstreams: {
        testPlugin: { serviceId: 'test-plugin', prefix: '/api/v1/plugins/test-plugin' },
        mcp: { serviceId: 'mcp-test', prefix: '/api/v1/mcp' },
        marketplaceRegistry: { serviceId: 'marketplace-registry', prefix: '/api/v1/marketplace-registry', rewritePrefix: '' },
      },
      staticTokens: {},
      auth: AuthConfigSchema.parse({ enabled: true }),
    };
    const logger = new NoOpLogger();
    const serviceTransport = mockServiceTransport({
      connectionInfo: () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }),
      call: async () => ({ ok: true, statusCode: 200, payload: null }),
      stream: async () => { throw new Error('unused'); },
    });
    app = await createServer(
      config,
      cache(),
      logger,
      { secret: 'test-secret-at-least-32-chars-long!' },
      undefined,
      serviceTransport,
      undefined,
      undefined,
      projectRouting,
      undefined,
      ({ method, url }) => routeInventory.push({ method, url }),
      undefined,
      [{ serviceId: 'rest', rewritePrefix: '/api/v1', healthCheck: '/health' } satisfies ProjectServiceDeclaration],
      { resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }) },
    );
    await app.ready();

    expect(routeInventory.some((route) => route.url.startsWith('/api/v1/plugins/test-plugin'))).toBe(true);
    expect(routeInventory.some((route) => route.url.startsWith('/api/v1/projects/'))).toBe(true);
    expect(routeInventory.some((route) => route.url.startsWith('/api/v1/mcp'))).toBe(true);
    expect(routeInventory.some((route) => route.url.startsWith('/api/v1/marketplace-registry'))).toBe(true);

    for (const route of routeInventory) {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const method = methods.find((candidate) => candidate !== 'HEAD' && candidate !== 'OPTIONS') ?? methods[0];
      if (!method || !isGateProbeMethod(method)) { continue; }
      const url = route.url.replace(/:([A-Za-z0-9_]+)/g, 'test-value').replace(/\*/g, 'probe');
      if (isPlatformPublicRoute(method, url)) { continue; }
      const gatewayUrl = 'http://gateway.test';
      const response = await app.inject({
        method,
        url,
        headers: { host: 'gateway.test' },
        ...(url === '/auth/register' ? {
          payload: { name: 'new-member', email: 'new-member@example.test', password: 'HumanPass123!' },
        } : {}),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
      expect(response.json(), `${method} ${url}`).toMatchObject({
        ok: false,
        error: {
          code: 'KB_AUTH_REQUIRED',
          hint: createErrorEnvelope('KB_AUTH_REQUIRED', { details: { gatewayUrl } }).hint,
          correlationId: expect.any(String),
        },
      });
    }
    expect(projectResolutions).toBe(0);
    expect(upstreamHits).toBe(0);

    const jwtConfig = { secret: 'test-secret-at-least-32-chars-long!' };
    const { token } = await signAccessToken({
      hostId: 'member-1', namespaceId: 'tenant-1', tier: 'pro', type: 'machine_access', permissions: ['packages:read'],
    }, jwtConfig);
    const authenticated = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/test-plugin/packages',
      headers: { authorization: `Bearer ${token}`, 'x-internal-secret': 'client-forgery', 'x-kb-auth-user-id': 'client-forgery' },
    });
    expect(authenticated.statusCode).toBe(200);
    expect(upstreamHits).toBe(1);
    expect(lastUpstreamHeaders).toMatchObject({
      'x-internal-secret': 'gateway-internal-secret',
      'x-kb-auth-user-id': 'member-1',
      'x-kb-auth-namespace-id': 'tenant-1',
      'x-kb-auth-permissions': '["packages:read"]',
    });

    for (const secretHeader of [undefined, 'client-invalid-secret']) {
      const internalAdapterCall = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/test-project/rest/internal/adapter-call',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(secretHeader ? { 'x-internal-secret': secretHeader } : {}),
        },
        payload: {
          requestId: 'gateway-route-auth-test',
          adapter: 'cache',
          method: 'get',
          args: ['gateway-route-auth-test'],
          context: { namespaceId: 'test', hostId: 'test' },
        },
      });
      expect(internalAdapterCall.statusCode, `client secret ${secretHeader ?? '<missing>'}`).toBe(403);
      expect(lastUpstreamUrl).toBe('/api/v1/internal/adapter-call');
      expect(lastUpstreamHeaders?.['x-internal-secret']).toBeUndefined();
      expect(lastUpstreamHeaders).toMatchObject({
        'x-kb-auth-user-id': 'member-1',
        'x-kb-auth-namespace-id': 'tenant-1',
      });
    }

    const anonymousRegistryRead = await app.inject({
      method: 'GET',
      url: '/api/v1/marketplace-registry/api/v1/resolve?identity=%40acme%2Fwidget',
      headers: {
        cookie: 'tracking=present',
        'x-internal-secret': 'client-forgery',
        'x-kb-auth-user-id': 'client-forgery',
        'x-kb-auth-namespace-id': 'forged-tenant',
      },
    });
    expect(anonymousRegistryRead.statusCode).toBe(200);
    expect(upstreamHits).toBe(4);
    expect(lastUpstreamHeaders).toMatchObject({ 'x-internal-secret': 'gateway-internal-secret' });
    expect(lastUpstreamHeaders?.['x-kb-auth-user-id']).toBeUndefined();
    expect(lastUpstreamHeaders?.['x-kb-auth-namespace-id']).toBeUndefined();
    expect(lastUpstreamUrl).toBe('/api/v1/resolve?identity=%40acme%2Fwidget');
    expect(lastUpstreamIdentityKind).toBe('service');
    expect(anonymousRegistryRead.json()).toMatchObject({ path: '/api/v1/resolve?identity=%40acme%2Fwidget' });

    const anonymousTarballRead = await app.inject({
      method: 'GET',
      url: '/api/v1/marketplace-registry/api/v1/packages/acme/widget/1.2.3/tarball?token=kbrt_read',
      headers: { cookie: 'tracking=present', 'x-kb-auth-user-id': 'forged-user' },
    });
    expect(anonymousTarballRead.statusCode).toBe(200);
    expect(lastUpstreamUrl).toBe('/api/v1/packages/acme/widget/1.2.3/tarball?token=kbrt_read');
    expect(lastUpstreamIdentityKind).toBe('service');
    expect(lastUpstreamHeaders).toMatchObject({ 'x-internal-secret': 'gateway-internal-secret' });
    expect(lastUpstreamHeaders?.['x-kb-auth-user-id']).toBeUndefined();

    const anonymousPublish = await app.inject({
      method: 'POST', url: '/api/v1/marketplace-registry/api/v1/packages/publish',
    });
    expect(anonymousPublish.statusCode).toBe(401);
    expect(upstreamHits).toBe(5);
  });

  it('rejects invalid bearer tokens with the same envelope and does not allow webhook plugin routes implicitly', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true }));
    const handler = vi.fn(async () => ({ ok: true }));
    app.get('/webhooks/plugin/event', handler);
    await app.ready();
    const response = await app.inject({
      method: 'GET', url: '/webhooks/plugin/event', headers: { authorization: 'Bearer invalid-token' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED', correlationId: expect.any(String) } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('logs the missing-session rejection used by the post-update protected request', async () => {
    const records: Array<Record<string, unknown>> = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        records.push(JSON.parse(String(chunk)) as Record<string, unknown>);
        callback();
      },
    });
    app = Fastify({ logger: { level: 'warn', stream } });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true }));
    app.get('/api/v1/projects', async () => ({ ok: true }));
    await app.ready();

    const response = await app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    expect(records).toContainEqual(expect.objectContaining({
      event: 'gateway.auth.rejected',
      reason: 'missing',
    }));
  });

  it('lets the self-guarded auth-readiness route decide whether this is a local operator', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true }));
    const handler = vi.fn(async (_request: FastifyRequest, reply: FastifyReply) => reply.code(404).send());
    app.get('/health/auth', handler);
    await app.ready();

    const response = await app.inject({ method: 'GET', url: '/health/auth' });
    expect(response.statusCode).toBe(404);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('answers CORS preflight without auth or handler dispatch, while ordinary OPTIONS remains gated', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true }));
    const handler = vi.fn(async () => ({ dispatched: true }));
    app.options('/api/v1/mcp', handler);
    app.options('/api/v1/private', handler);
    await app.ready();

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/mcp',
      headers: {
        origin: 'https://studio.example.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
    expect(preflight.headers['access-control-allow-headers']).toContain('authorization');

    const ordinary = await app.inject({ method: 'OPTIONS', url: '/api/v1/private' });
    expect(ordinary.statusCode).toBe(401);
    expect(ordinary.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED', correlationId: expect.any(String) } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('replaces client-supplied bridge headers with the authenticated gateway identity', async () => {
    app = Fastify({ logger: false });
    const jwtConfig = { secret: 'test-secret-at-least-32-chars-long!' };
    app.addHook('onRequest', createAuthMiddleware(cache(), jwtConfig, {
      authEnabled: true,
      internalSecret: 'gateway-internal-secret',
    }));
    app.get('/api/v1/plugins/registry/packages', async (request) => ({
      internalSecret: request.headers['x-internal-secret'],
      userId: request.headers['x-kb-auth-user-id'],
      namespaceId: request.headers['x-kb-auth-namespace-id'],
      permissions: request.headers['x-kb-auth-permissions'],
    }));
    await app.ready();
    const { token } = await signAccessToken({
      hostId: 'member-1', namespaceId: 'tenant-1', tier: 'pro', type: 'machine_access', permissions: ['packages:read'],
    }, jwtConfig);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/registry/packages',
      headers: {
        authorization: `Bearer ${token}`,
        'x-internal-secret': 'forged',
        'x-kb-auth-user-id': 'forged-user',
        'x-kb-auth-namespace-id': 'forged-tenant',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      internalSecret: 'gateway-internal-secret',
      userId: 'member-1',
      namespaceId: 'tenant-1',
      permissions: '["packages:read"]',
    });
  });

  it('allows public registry reads anonymously and forwards an optional valid identity', async () => {
    app = Fastify({ logger: false });
    const jwtConfig = { secret: 'test-secret-at-least-32-chars-long!' };
    app.addHook('onRequest', createAuthMiddleware(cache(), jwtConfig, {
      authEnabled: true,
      internalSecret: 'gateway-internal-secret',
    }));
    app.get('/api/v1/marketplace-registry/api/v1/packages/acme/widget', async (request) => ({
      secret: request.headers['x-internal-secret'],
      user: request.headers['x-kb-auth-user-id'],
    }));
    await app.ready();

    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/marketplace-registry/api/v1/packages/acme/widget' });
    expect(anonymous.statusCode).toBe(200);
    expect(anonymous.json()).toEqual({ secret: 'gateway-internal-secret' });

    const { token } = await signAccessToken({
      hostId: 'member-1', namespaceId: 'tenant-1', tier: 'pro', type: 'machine_access', permissions: ['packages:read'],
    }, jwtConfig);
    const authenticated = await app.inject({
      method: 'GET',
      url: '/api/v1/marketplace-registry/api/v1/packages/acme/widget',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authenticated.statusCode).toBe(200);
    expect(authenticated.json()).toEqual({ secret: 'gateway-internal-secret', user: 'member-1' });

    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v1/marketplace-registry/api/v1/packages/acme/widget',
      headers: { authorization: 'Bearer not-valid' },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED', correlationId: expect.any(String) } });
  });

  // case: S-268.1
  it('forwards anonymous Registry resolve and tarball reads through the trusted Gateway path only', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret-at-least-32-chars-long!' }, {
      authEnabled: true,
      internalSecret: 'gateway-internal-secret',
    }));
    const paths = [
      '/api/v1/marketplace-registry/api/v1/resolve?identity=%40acme%2Fwidget',
      '/api/v1/marketplace-registry/api/v1/packages/acme/widget/1.2.3/tarball',
      '/api/v1/registry/packages/acme/widget/versions',
      '/api/v1/marketplace-registry/api/v1/packages/acme/widget/versions',
      '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/widget/versions',
    ];
    for (const path of paths) {
      app.get(path.split('?')[0]!, async (request) => ({
        secret: request.headers['x-internal-secret'],
        user: request.headers['x-kb-auth-user-id'],
      }));
    }
    const versionPaths = [
      '/api/v1/registry/packages/acme/widget/versions',
      '/api/v1/marketplace-registry/api/v1/packages/acme/widget/versions',
      '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/widget/versions',
    ];
    for (const path of versionPaths) {
      app.post(path, async () => ({ ok: true }));
      app.delete(path, async () => ({ ok: true }));
    }
    app.get('/auth/tokens', async () => ({ ok: true }));
    app.post('/api/v1/registry/packages/publish', async () => ({ ok: true }));
    app.post('/api/v1/registry/packages/acme/widget/versions/1.0.0/yank', async () => ({ ok: true }));
    app.post('/api/v1/marketplace-registry/api/v1/packages/publish', async () => ({ ok: true }));
    await app.ready();

    for (const path of paths) {
      const response = await app.inject({ method: 'GET', url: path });
      expect(response.statusCode, `GET ${path}`).toBe(200);
      expect(response.json(), `GET ${path}`).toEqual({ secret: 'gateway-internal-secret' });
    }
    for (const path of versionPaths) {
      const head = await app.inject({ method: 'HEAD', url: path });
      expect(head.statusCode, `HEAD ${path}`).toBe(200);
      const forgedGet = await app.inject({
        method: 'GET',
        url: path,
        headers: { 'x-internal-secret': 'forged', 'x-kb-auth-user-id': 'forged-user' },
      });
      expect(forgedGet.statusCode, `forged GET ${path}`).toBe(200);
      expect(forgedGet.json(), `forged GET ${path}`).toEqual({ secret: 'gateway-internal-secret' });
      expect((await app.inject({ method: 'POST', url: path })).statusCode, `POST ${path}`).toBe(401);
      expect((await app.inject({ method: 'DELETE', url: path })).statusCode, `DELETE ${path}`).toBe(401);
    }

    const forged = await app.inject({
      method: 'GET',
      url: paths[1]!,
      headers: { 'x-internal-secret': 'forged', 'x-kb-auth-user-id': 'forged-user' },
    });
    expect(forged.statusCode).toBe(200);
    expect(forged.json()).toEqual({ secret: 'gateway-internal-secret' });

    expect((await app.inject({ method: 'GET', url: '/auth/tokens' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/registry/packages/publish' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/registry/packages/acme/widget/versions/1.0.0/yank' })).statusCode).toBe(401);
    const publish = await app.inject({ method: 'POST', url: '/api/v1/marketplace-registry/api/v1/packages/publish' });
    expect(publish.statusCode).toBe(401);
  });

  it('admits only exact manifest-declared webhook routes and documented public route/method pairs', () => {
    const manifest = {
      webhooks: { handlers: [{ event: 'payment.created', handler: './handler.js#default', auth: { type: 'secret', header: 'x-hook-signature' } }] },
    } as ManifestV3;
    const declared = [{ pluginId: '@acme/payments', manifest }];
    expect(isDeclaredWebhookRoute('POST', '/webhooks/%40acme%2Fpayments/payment.created', declared)).toBe(true);
    expect(isDeclaredWebhookRoute('GET', '/webhooks/%40acme%2Fpayments/payment.created', declared)).toBe(false);
    expect(isDeclaredWebhookRoute('POST', '/webhooks/%40acme%2Fpayments/other', declared)).toBe(false);
    expect(isDeclaredWebhookRoute('POST', '/webhooks/%40acme%2Fpayments/payment.created/instance', declared)).toBe(false);
    expect(isDeclaredWebhookRoute('POST', '/webhooks/%40acme%2Fother/payment.created', declared)).toBe(false);
    expect(isPlatformPublicRoute('GET', '/studio/assets/app.js')).toBe(true);
    expect(isPlatformPublicRoute('POST', '/studio/assets/app.js')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/health/auth')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/health/identity')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/marketplace-registry/api/v1/packages')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/marketplace-registry/api/v1/resolve')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/1.2.3/tarball')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/channels')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/resolve')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/1.2.3/tarball')).toBe(true);
    expect(isPlatformPublicRoute('GET', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/channels')).toBe(true);
    // Public /api/v1/registry alias and marketplace-registry reads (GET & HEAD)
    for (const method of ['GET', 'HEAD'] as const) {
      expect(isPlatformPublicRoute(method, '/api/v1/registry/resolve')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages/acme/pkg')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages/acme/pkg/stats')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages/acme/pkg/channels')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages/acme/pkg/versions')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/registry/packages/acme/pkg/1.2.3/tarball')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(true);
      expect(isPlatformPublicRoute(method, '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(true);
    }
    // Mutating, private, and admin routes remain strictly authenticated
    expect(isPlatformPublicRoute('GET', '/auth/tokens')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/resolve')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/publish')).toBe(false);
    expect(isPlatformPublicRoute('PATCH', '/api/v1/registry/packages/acme/pkg/meta')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/1.2.3/yank')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('DELETE', '/api/v1/registry/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/versions/1.0.0/yank')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/api/v1/registry/packages/acme/pkg/versions/1.0.0/yank')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/deprecate')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/channels/stable/promote')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/share/token')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/packages/acme/pkg/share/allowlist')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/api/v1/registry/my/packages')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/registry/admin/packages/acme/pkg/feature')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/marketplace-registry/api/v1/resolve')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('DELETE', '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/api/v1/marketplace-registry/api/v1/packages/acme/pkg/versions/1.0.0/yank')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('DELETE', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/versions')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/api/v1/projects/prj_demo/marketplace-registry/api/v1/packages/acme/pkg/versions/1.0.0/yank')).toBe(false);
    expect(isPlatformPublicRoute('GET', '/api/v1/plugins/custom/health')).toBe(false);
    expect(isPlatformPublicRoute('POST', '/api/v1/marketplace-registry/api/v1/packages/publish')).toBe(false);
  });

  it('lets the explicit login, refresh, bootstrap, health, and Studio shell routes through anonymously', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true }));
    app.get('/health', async () => ({ ok: true }));
    app.post('/auth/login/cli', async () => ({ ok: true }));
    app.post('/auth/refresh/cli', async () => ({ ok: true }));
    app.post('/auth/activate', async () => ({ ok: true }));
    app.post('/hosts/register', async () => ({ ok: true }));
    app.get('/studio/assets/main.js', async () => 'asset');
    await app.ready();

    for (const [method, url] of [
      ['GET', '/health'], ['POST', '/auth/login/cli'], ['POST', '/auth/refresh/cli'],
      ['POST', '/auth/activate'], ['GET', '/studio/assets/main.js'],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode, url).toBe(200);
    }
    // audit: F-GW-06 — secured mode denies unauthenticated loopback POST /hosts/register.
    const hostRegister = await app.inject({
      method: 'POST',
      url: '/hosts/register',
      remoteAddress: '127.0.0.1',
      headers: { host: 'localhost:4000' },
    });
    expect(hostRegister.statusCode).toBe(401);
  });

  it('lets extensionless Studio deep links load the shell before login when Studio is enabled', async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, { authEnabled: true, studioEnabled: true }));
    const shell = vi.fn(async () => '<html>studio shell</html>');
    app.get('/projects/:projectId', shell);
    await app.ready();

    const response = await app.inject({ method: 'GET', url: '/projects/abc' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('studio shell');
    expect(shell).toHaveBeenCalledOnce();
  });

  // case: S-259.1
  it('returns the reissue diagnostic for a signed machine token outside the current claim contract', async () => {
    let upstreamHits = 0;
    upstream = createHttpServer((_request, response) => {
      upstreamHits += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => { upstream!.listen(0, '127.0.0.1', resolve); });
    const upstreamPort = (upstream.address() as { port: number }).port;
    previousInternalSecret = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = 'gateway-internal-secret';
    const logger = new NoOpLogger();
    const serviceTransport = mockServiceTransport({
      connectionInfo: () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }),
      call: async () => ({ ok: true, statusCode: 200, payload: null }),
      stream: async () => { throw new Error('unused'); },
    });
    const projectRouting: ProjectRouting = {
      status: () => ({ limit: 1, active: 0, runtimes: [] }),
      acquire: async () => ({ host: '127.0.0.1', port: upstreamPort, headers: {}, release: () => undefined }),
    };
    const secured = await createServer(
      GatewayConfigSchema.parse({ access: { mode: 'secured' }, upstreams: {
        testPlugin: { serviceId: 'test-plugin', prefix: '/api/v1/plugins/test-plugin' },
      } }),
      cache(), logger, { secret: 'test-secret-at-least-32-chars-long!' }, undefined, serviceTransport,
      undefined, undefined, projectRouting, undefined, undefined, undefined,
      [{ serviceId: 'mcp', rewritePrefix: '/api/v1', healthCheck: '/health' } satisfies ProjectServiceDeclaration],
      { resolveProjectService: async () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}` }) },
    );
    app = secured;
    await app.ready();

    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: 'HS256' })}.${encode({
      iss: 'kb-labs', sub: 'agent-1', iat: now, exp: now + 900,
      namespaceId: 'tenant-1', tier: 'pro', type: 'machine_access', permissions: ['packages:read'],
    })}`;
    const signature = createHmac('sha256', 'test-secret-at-least-32-chars-long!').update(unsigned).digest('base64url');
    const token = `${unsigned}.${signature}`;

    for (const url of ['/api/v1/plugins/test-plugin/packages', '/api/v1/projects/test-project/mcp']) {
      const response = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}`, host: 'gateway.test' } });
      expect(response.statusCode, url).toBe(401);
      expect(response.json(), url).toMatchObject({
        ok: false,
        error: {
          ...createErrorEnvelope('KB_AUTH_TOKEN_REISSUE_REQUIRED', { details: { gatewayUrl: 'http://gateway.test' } }),
          correlationId: expect.any(String),
        },
      });
    }
    expect(upstreamHits).toBe(0);
  });
});

function isGateProbeMethod(method: string): method is 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' {
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
}

// case: S-369.11
it('marks only same-origin local Studio requests as local operator', async () => {
  const server = Fastify();
  server.addHook('onRequest', createAuthMiddleware(cache(), { secret: 'test-secret' }, {
    authEnabled: false, internalSecret: 'gateway-internal-secret',
  }));
  server.get('/echo', async req => req.authContext);
  server.post('/echo', async req => req.authContext);
  server.get('/internal/echo', async req => ({ source: req.headers['x-kb-auth-source'] }));
  const base = { host: 'localhost:4000', 'sec-fetch-site': 'same-origin' };
  const request = (method: 'GET' | 'POST', headers: Record<string, string>, remoteAddress = '127.0.0.1') =>
    server.inject({ method, url: '/echo', headers, remoteAddress });
  try {
    expect((await request('GET', base)).json().source).toBe('local-studio');
    expect((await request('POST', { ...base, origin: 'http://localhost:4000' })).json().source).toBe('local-studio');
    // audit: F-GW-01 — preserve UX-01 split-port local Studio origins on direct loopback without proxy headers.
    expect((await request('POST', { host: 'localhost:4000', origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' })).json().source).toBe('local-studio');
    expect((await request('GET', { host: 'localhost:4000', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site' })).json().source).toBe('local-studio');
    expect((await request('POST', { host: '127.0.0.1:4000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' })).json().source).toBe('local-studio');
    const rejectedHeaders: Record<string, string>[] = [
      { host: 'localhost:4000' }, { ...base, authorization: 'Bearer token' },
      { ...base, 'x-forwarded-for': '127.0.0.1' }, { ...base, 'x-forwarded-port': '443' },
      { ...base, via: '1.1 proxy' }, { ...base, 'cf-connecting-ip': '203.0.113.10' },
      { ...base, host: 'example.org' }, { ...base, host: 'localhost:4000/evil' },
      { ...base, 'sec-fetch-site': 'cross-site' },
      { host: 'localhost:4000', origin: 'http://localhost:3000', 'sec-fetch-site': 'cross-site' },
      { host: 'localhost:4000', origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site', 'x-forwarded-for': '203.0.113.1' },
      { host: 'localhost:4000', origin: 'http://localhost:9999', 'sec-fetch-site': 'same-site' },
    ];
    for (const headers of rejectedHeaders) {
      expect((await request('GET', headers)).json().source).toBeUndefined();
    }
    const forged = await server.inject({ method: 'GET', url: '/internal/echo',
      headers: { host: 'localhost:4000', 'x-kb-auth-source': 'local-studio' } });
    expect(forged.json().source).toBeUndefined();
    const remoteRes = await request('GET', base, '192.0.2.1');
    expect(remoteRes.statusCode).toBe(403);
    expect(remoteRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect((await request('POST', base)).json().source).toBeUndefined();
    const evilPost = await request('POST', { ...base, origin: 'http://evil.example' });
    expect(evilPost.statusCode).toBe(403);
    expect(evilPost.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
  } finally { await server.close(); }
});
