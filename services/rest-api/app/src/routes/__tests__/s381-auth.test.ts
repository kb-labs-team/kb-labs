import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { platform } from '@kb-labs/core-runtime';
import type { ILogReader, LogRecord } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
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
const logOperatorHeaders = forwardedIdentityHeaders({
  type: 'user',
  userId: 'admin-1',
  namespaceId: 'tenant-a',
  tier: 'pro',
  permissions: [PERMISSIONS.USERS_READ, PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ],
}, internalSecret);

const sampleLog: LogRecord = {
  id: 'log-1',
  timestamp: 1700000000000,
  level: 'info',
  message: 'hello',
  source: 'rest',
  fields: { requestId: 'req-1', tenantId: 'tenant-a' },
};

const untaggedLog: LogRecord = {
  id: 'log-untagged',
  timestamp: 1700000000010,
  level: 'info',
  message: 'untagged secret',
  source: 'rest',
  fields: { requestId: 'req-1' },
};

const tenantBLog: LogRecord = {
  id: 'log-tenant-b',
  timestamp: 1700000000020,
  level: 'info',
  message: 'tenant b secret',
  source: 'rest',
  fields: { requestId: 'req-1', tenantId: 'tenant-b' },
};

const syntheticKbToken = ['kbl', 'pat', 'abcdefghijklmnop1234'].join('_');
const syntheticRuntimeToken = ['kbrt', 'abcdefghijklmnopqrstuv'].join('_');
const syntheticJwt = [
  ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
  ['eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0'].join(''),
  'signature_segment_123456',
].join('.');
const syntheticBearer = ['Bearer', syntheticJwt].join(' ');
const syntheticDbUri = ['postgres://', 'admin:secret', '@db.internal.com:5432/app'].join('');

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
        headers: { ...logOperatorHeaders, origin: 'https://evil.example' },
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
  it('excludes untagged and cross-tenant logs across all secured log endpoints', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const mixedLogs = [sampleLog, untaggedLog, tenantBLog];
    mockLogs.query = vi.fn().mockResolvedValue({
      logs: mixedLogs,
      total: mixedLogs.length,
      hasMore: false,
      source: 'buffer',
    });
    mockLogs.getById = vi.fn(async (id: string) => mixedLogs.find((rec) => rec.id === id) ?? null);

    let streamCallback: ((log: LogRecord) => void) | undefined;
    mockLogs.subscribe = vi.fn((cb: (log: LogRecord) => void) => {
      streamCallback = cb;
      return () => {};
    });

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/logs',
      headers: logOperatorHeaders,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['log-1']);
    expect(listRes.json().data.total).toBe(1);

    const untaggedById = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-untagged',
      headers: logOperatorHeaders,
    });
    expect(untaggedById.statusCode).toBe(404);

    const crossTenantById = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-tenant-b',
      headers: logOperatorHeaders,
    });
    expect(crossTenantById.statusCode).toBe(404);

    const untaggedRelated = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-untagged/related',
      headers: logOperatorHeaders,
    });
    expect(untaggedRelated.statusCode).toBe(404);

    const crossTenantRelated = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-tenant-b/related',
      headers: logOperatorHeaders,
    });
    expect(crossTenantRelated.statusCode).toBe(404);

    const ownRelated = await app.inject({
      method: 'GET',
      url: '/api/v1/logs/log-1/related',
      headers: logOperatorHeaders,
    });
    expect(ownRelated.statusCode).toBe(200);
    expect(ownRelated.json().data.logs).toHaveLength(0);

    const sumRes = await app.inject({
      method: 'POST',
      url: '/api/v1/logs/summarize',
      headers: logOperatorHeaders,
      payload: {},
    });
    expect(sumRes.statusCode).toBe(200);
    expect(sumRes.json().data.summary.total).toBe(1);

    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    try {
      const response = await fetch(`${origin}/api/v1/logs/stream`, {
        headers: logOperatorHeaders,
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(mockLogs.subscribe).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ tenantId: 'tenant-a' }),
      );
      streamCallback?.(untaggedLog);
      streamCallback?.(tenantBLog);
      streamCallback?.(sampleLog);

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let chunk = '';
      for (let i = 0; i < 10 && !chunk.includes('log-1'); i += 1) {
        const readPromise = reader.read();
        const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
          setTimeout(() => resolve({ done: true, value: undefined }), 1000);
        });
        const { done, value } = await Promise.race([readPromise, timeoutPromise]);
        if (value) {
          chunk += decoder.decode(value, { stream: true });
        }
        if (done) {
          break;
        }
      }
      expect(chunk).toContain('log-1');
      expect(chunk).not.toContain('log-untagged');
      expect(chunk).not.toContain('log-tenant-b');
    } finally {
      abort.abort();
    }
  });

  // case: S-381.2
  it('clamps GET /api/v1/logs?limit=99999 to 1000', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const wildcardOperatorHeaders = forwardedIdentityHeaders({
      type: 'user',
      userId: 'admin-1',
      namespaceId: 'tenant-a',
      tier: 'pro',
      permissions: ['*'],
    }, internalSecret);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/logs?limit=99999',
      headers: wildcardOperatorHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(mockLogs.query).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ limit: 1000 }),
    );
  });

  // case: S-381.2
  it('redacts secrets one-way in /api/v1/logs/summarize prompt, topErrors, fallback summary, and aiSummary', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const secretLogs: LogRecord[] = [
      {
        id: 'err-1',
        timestamp: 1700000000000,
        level: 'error',
        message: `Auth failed token=${syntheticKbToken} db=${syntheticDbUri}`,
        source: 'rest',
        fields: {
          tenantId: 'tenant-a',
          err: `Header ${syntheticBearer}`,
        },
      },
      {
        id: 'err-2',
        timestamp: 1700000000001,
        level: 'error',
        message: `Auth failed token=${syntheticRuntimeToken} db=${syntheticDbUri}`,
        source: 'rest',
        fields: {
          tenantId: 'tenant-a',
          error: { stack: `Error: boom ${syntheticJwt}\n at fn (a.ts:1:1)` },
        },
      },
    ];
    mockLogs.query = vi.fn().mockResolvedValue({
      logs: secretLogs,
      total: secretLogs.length,
      hasMore: false,
      source: 'buffer',
    });

    const llmSpy = vi.fn().mockResolvedValue({
      content: `Echoed ${syntheticKbToken} and ${syntheticJwt} and ${syntheticDbUri}`,
    });
    vi.spyOn(platform, 'documentDatabase', 'get').mockReturnValue(
      new InMemoryDocumentDatabase() as unknown as typeof platform.documentDatabase,
    );
    vi.spyOn(platform, 'llm', 'get').mockReturnValue({ complete: llmSpy } as unknown as typeof platform.llm);

    const llmRes = await app.inject({
      method: 'POST',
      url: '/api/v1/logs/summarize',
      headers: logOperatorHeaders,
      payload: { question: `Why did ${syntheticKbToken} fail?`, groupBy: 'plugin' },
    });
    expect(llmRes.statusCode).toBe(200);
    const sentPrompt = String(llmSpy.mock.calls[0]?.[0] ?? '');
    for (const secret of [syntheticKbToken, syntheticRuntimeToken, syntheticJwt, 'admin:secret']) {
      expect(sentPrompt).not.toContain(secret);
      expect(llmRes.body).not.toContain(secret);
    }
    expect(sentPrompt).toContain('[REDACTED:kb-labs-token]');
    expect(sentPrompt).toContain('[REDACTED:kb-runtime-token]');
    expect(sentPrompt).toContain('[REDACTED:auth-header-token]');
    expect(sentPrompt).toContain('[REDACTED:jwt]');
    expect(sentPrompt).toContain('[REDACTED:postgres-uri]');
    expect(llmRes.json().data.summary.stats.topErrors).toEqual([
      { message: 'Auth failed token=[REDACTED:kb-labs-token] db=[REDACTED:postgres-uri]', count: 1 },
      { message: 'Auth failed token=[REDACTED:kb-runtime-token] db=[REDACTED:postgres-uri]', count: 1 },
    ]);
    const unknownGroup = llmRes.json().data.summary.groups.unknown as Array<Record<string, unknown>>;
    expect(unknownGroup).toHaveLength(2);
    for (const secret of [syntheticKbToken, syntheticRuntimeToken, syntheticJwt, 'admin:secret']) {
      expect(JSON.stringify(unknownGroup)).not.toContain(secret);
    }
    expect(llmRes.json().data.aiSummary).toBe(
      'Echoed [REDACTED:kb-labs-token] and [REDACTED:jwt] and [REDACTED:postgres-uri]',
    );

    vi.spyOn(platform, 'llm', 'get').mockReturnValue(undefined as unknown as typeof platform.llm);
    const fallbackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/logs/summarize',
      headers: logOperatorHeaders,
      payload: { question: `Fallback ${syntheticRuntimeToken}` },
    });
    expect(fallbackRes.statusCode).toBe(200);
    for (const secret of [syntheticKbToken, syntheticRuntimeToken, syntheticJwt, 'admin:secret']) {
      expect(fallbackRes.body).not.toContain(secret);
    }
    expect(fallbackRes.json().data.aiSummary).toContain('[REDACTED:kb-labs-token]');
    expect(fallbackRes.json().data.aiSummary).toContain('[REDACTED:postgres-uri]');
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

  // case: S-381.9
  it('omits wildcard Access-Control-Allow-Origin on /logs/stream in local mode for untrusted origins', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', '');
    vi.stubEnv('KB_MCP_AUTH_MODE', 'local');
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    try {
      const response = await fetch(`${origin}/api/v1/logs/stream`, {
        headers: { origin: 'https://evil.example' },
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    } finally {
      abort.abort();
    }
  });

  // case: S-381.9
  it('omits localhost credentialed CORS reflection on /logs/stream in secured mode', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const abort = new AbortController();
    try {
      const response = await fetch(`${origin}/api/v1/logs/stream`, {
        headers: { ...logOperatorHeaders, origin: 'http://localhost:5173' },
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();
      expect(response.headers.get('vary')).toBe('Origin');
    } finally {
      abort.abort();
    }
  });
});
