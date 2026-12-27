import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { platform } from '@kb-labs/core-runtime';
import type { ILogReader, LogRecord } from '@kb-labs/core-platform';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';
import { registerLogRoutes } from '../logs.js';
import { registerPlatformRoutes } from '../platform.js';

const mockLoadEffectiveConfig = vi.fn();
vi.mock(import('@kb-labs/core-config'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadEffectiveConfig: (...args: unknown[]) => mockLoadEffectiveConfig(...args),
  };
});

const internalSecret = 'rest-s381-secret';
const config: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: { origins: [], allowCredentials: true, profile: 'dev' },
  plugins: [],
  mockMode: false,
};
const memberHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'member-1',
  namespaceId: 'tenant-a',
  tier: 'free',
  permissions: [PERMISSIONS.PROJECTS_READ],
}, internalSecret);
const operatorHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'admin-1',
  namespaceId: 'tenant-a',
  tier: 'pro',
  permissions: [PERMISSIONS.USERS_READ],
}, internalSecret);

const sampleLog: LogRecord = {
  id: 'log-1',
  timestamp: 1700000000000,
  level: 'info',
  message: 'hello',
  source: 'rest',
  fields: { requestId: 'req-1' },
};

describe('REST platform config and logs auth guards (S-381.2)', () => {
  let app: FastifyInstance;
  let mockLogs: Partial<ILogReader>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockLogs = {
      query: vi.fn().mockResolvedValue({ logs: [sampleLog], total: 1, hasMore: false, source: 'buffer' }),
      search: vi.fn().mockResolvedValue({ logs: [sampleLog], total: 1, hasMore: false }),
      getById: vi.fn().mockResolvedValue(sampleLog),
      getStats: vi.fn().mockResolvedValue({}),
      getCapabilities: vi.fn().mockReturnValue({
        hasBuffer: true,
        hasPersistence: false,
        hasSearch: true,
        hasStreaming: true,
      }),
      subscribe: vi.fn(() => () => {}),
    };
    vi.spyOn(platform, 'logs', 'get').mockReturnValue(mockLogs as ILogReader);
    mockLoadEffectiveConfig.mockResolvedValue({
      data: {
        platform: {
          adapters: { db: 'postgres' },
          adapterOptions: {
            db: {
              dsn: 'postgres://user:pass@host/db',
              connectionString: 'postgres://user:pass@host/other',
              privateKey: '-----BEGIN KEY-----',
              cookie: 'sid=secret',
              bearer: 'jwt-token',
              webhook: 'https://hooks.example.com/secret',
              host: 'db.internal',
              endpoints: [
                { url: 'https://ok.example', webhookUrl: 'https://hooks.example.com/nested' },
                ['plain', { dsn: 'nested-dsn' }],
              ],
              webhooks: ['https://hooks.example.com/a', 'https://hooks.example.com/b'],
            },
          },
          execution: { mode: 'in-process' },
        },
      },
    });

    app = Fastify({ logger: false }) as unknown as FastifyInstance;
    registerEnvelopeMiddleware(app, config);
    await registerPlatformRoutes(app, config, '/tmp');
    await registerLogRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
    vi.restoreAllMocks();
  });

  // case: S-381.2
  it('guards /platform/config and /logs* with requireRestOperator when GATEWAY_INTERNAL_SECRET is set', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const routes = [
      { method: 'GET' as const, url: '/api/v1/platform/config' },
      { method: 'GET' as const, url: '/api/v1/logs' },
      { method: 'GET' as const, url: '/api/v1/logs/log-1' },
      { method: 'GET' as const, url: '/api/v1/logs/log-1/related' },
      { method: 'GET' as const, url: '/api/v1/logs/stream' },
      { method: 'GET' as const, url: '/api/v1/logs/stats' },
      { method: 'POST' as const, url: '/api/v1/logs/summarize', payload: {} },
    ];

    for (const route of routes) {
      const anon = await app.inject({ method: route.method, url: route.url, payload: route.payload });
      expect(anon.statusCode, `${route.method} ${route.url} anon`).toBe(401);
      expect(anon.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });

      const denied = await app.inject({ method: route.method, url: route.url, headers: memberHeaders, payload: route.payload });
      expect(denied.statusCode, `${route.method} ${route.url} member`).toBe(403);
      expect(denied.json()).toMatchObject({ error: { code: 'KB_AUTH_FORBIDDEN' } });
    }

    expect(mockLoadEffectiveConfig).not.toHaveBeenCalled();
    expect(mockLogs.query).not.toHaveBeenCalled();
    expect(mockLogs.getById).not.toHaveBeenCalled();
    expect(mockLogs.getStats).not.toHaveBeenCalled();
    expect(mockLogs.getCapabilities).not.toHaveBeenCalled();
  });

  // case: S-381.2
  it('redacts expanded sensitive keys recursively across objects and arrays for operators', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/config',
      headers: operatorHeaders,
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.adapterOptions.db.dsn).toBe('***REDACTED***');
    expect(data.adapterOptions.db.connectionString).toBe('***REDACTED***');
    expect(data.adapterOptions.db.privateKey).toBe('***REDACTED***');
    expect(data.adapterOptions.db.cookie).toBe('***REDACTED***');
    expect(data.adapterOptions.db.bearer).toBe('***REDACTED***');
    expect(data.adapterOptions.db.webhook).toBe('***REDACTED***');
    expect(data.adapterOptions.db.host).toBe('db.internal');
    expect(data.adapterOptions.db.endpoints[0].url).toBe('https://ok.example');
    expect(data.adapterOptions.db.endpoints[0].webhookUrl).toBe('***REDACTED***');
    expect(data.adapterOptions.db.endpoints[1][1].dsn).toBe('***REDACTED***');
    expect(data.adapterOptions.db.webhooks).toEqual(['***REDACTED***', '***REDACTED***']);
    expect(data.redacted).toEqual(expect.arrayContaining([
      'db.dsn',
      'db.connectionString',
      'db.privateKey',
      'db.cookie',
      'db.bearer',
      'db.webhook',
      'db.endpoints[0].webhookUrl',
      'db.endpoints[1][1].dsn',
      'db.webhooks[0]',
      'db.webhooks[1]',
    ]));
  });

  // case: S-381.2
  it('omits wildcard Access-Control-Allow-Origin on /logs/stream when GATEWAY_INTERNAL_SECRET is set', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    try {
      const response = await fetch(`${origin}/api/v1/logs/stream`, {
        headers: { ...operatorHeaders, origin: 'https://evil.example' },
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      abort.abort();
    }
  });

  // regression: wildcard Owner permission satisfies requireRestOperator
  it('allows a forwarded Owner identity carrying wildcard permissions on /api/v1/platform/config', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const ownerHeaders = forwardedIdentityHeaders({
      type: 'user',
      userId: 'owner-1',
      namespaceId: 'tenant-a',
      tier: 'enterprise',
      permissions: ['*'],
    }, internalSecret);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/platform/config',
      headers: ownerHeaders,
    });
    expect(res.statusCode).toBe(200);
  });

  // case: S-381.2
  it('fails closed with 401 on /platform/config and /logs* when KB_TOPOLOGY=secured even if secret is unset', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', 'secured');
    vi.stubEnv('KB_MCP_AUTH_MODE', 'local');

    for (const route of [
      { method: 'GET' as const, url: '/api/v1/platform/config' },
      { method: 'GET' as const, url: '/api/v1/logs' },
      { method: 'GET' as const, url: '/api/v1/logs/stats' },
      { method: 'POST' as const, url: '/api/v1/logs/summarize', payload: {} },
    ]) {
      const res = await app.inject({ method: route.method, url: route.url, payload: route.payload });
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401);
      expect(res.json()).toMatchObject({ error: { code: 'KB_AUTH_REQUIRED' } });
    }

    expect(mockLoadEffectiveConfig).not.toHaveBeenCalled();
    expect(mockLogs.query).not.toHaveBeenCalled();
    expect(mockLogs.getStats).not.toHaveBeenCalled();
  });
});
