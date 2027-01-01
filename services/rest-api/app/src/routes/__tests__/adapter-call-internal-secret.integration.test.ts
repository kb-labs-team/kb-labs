import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuotaGovernanceEngine } from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';

const { mockCache, mockStorage, mockLlm, mockEmbeddings } = vi.hoisted(() => ({
  mockCache: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  },
  mockStorage: {
    read: vi.fn(async () => 'ok'),
    write: vi.fn(async () => undefined),
  },
  mockLlm: {
    complete: vi.fn(async () => ({ text: 'ok', usage: { promptTokens: 5, completionTokens: 5 } })),
  },
  mockEmbeddings: {
    embed: vi.fn(async () => [0.1, 0.2]),
  },
}));

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
    cache: mockCache,
    getAdapter: (name: string) => {
      if (name === 'storage') { return mockStorage; }
      if (name === 'llm') { return mockLlm; }
      if (name === 'embeddings') { return mockEmbeddings; }
      return { get: async () => null };
    },
  },
}));

import { registerAdapterCallRoutes } from '../adapter-call.js';

describe('REST internal adapter-call route authentication and quota governance', () => {
  const previousSecret = process.env.GATEWAY_INTERNAL_SECRET;
  afterEach(() => {
    vi.clearAllMocks();
    if (previousSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
    else { process.env.GATEWAY_INTERNAL_SECRET = previousSecret; }
  });

  const makeBilling = (tenantId: string, hostId: string) => ({
    installationId: 'inst-1',
    mode: 'secured' as const,
    tenantId,
    projectId: 'prj-1',
    subjectKind: 'user' as const,
    subjectId: 'u-auth',
    credentialKind: 'session',
    credentialId: 'cred-1',
    executingPluginId: 'host-agent',
    executionId: 'exec-1',
    operationId: 'op-1',
    fundingClass: 'caller' as const,
    settlementOwner: true,
    hostId,
  });

  it('executes only when the caller supplies the route secret and authoritative executionRequestId', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app, {
      resolveExecutionBillingContext: async (id) =>
        id === 'exec-req-1' ? makeBilling('test', 'test') : null,
    });
    await app.ready();

    try {
      const payload = {
        requestId: 'rest-route-auth-test',
        adapter: 'cache',
        method: 'get',
        args: ['rest-route-auth-test'],
        context: { namespaceId: 'test', hostId: 'test', executionRequestId: 'exec-req-1' },
      };
      const authorized = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload,
      });
      expect(authorized.statusCode).toBe(200);

      for (const [url, expectedStatus] of [
        ['/api/v1/internal/adapter-call', 403],
        ['/api/v1/internal/%61dapter-call', 403],
        ['/api/v1/%69nternal/adapter-call', 403],
        ['/api/v1//internal/adapter-call', 404],
        ['/api/v1/internal/../internal/adapter-call', 403],
        ['/api/v1/internal%2Fadapter-call', 404],
      ] as const) {
        const denied = await app.inject({
          method: 'POST',
          url,
          headers: { 'x-internal-secret': 'invalid-route-secret' },
          payload,
        });
        expect(denied.statusCode, url).toBe(expectedStatus);
        if (denied.statusCode === 403) {
          expect(denied.json().error.code, url).toBe('KB_AUTH_FORBIDDEN');
        }
      }
    } finally {
      await app.close();
    }
  });

  it('fails closed with 403 KB_AUTH_FORBIDDEN and 0 execution when executionRequestId missing, unknown, or hostId mismatched', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app, {
      mode: 'secured',
      resolveExecutionBillingContext: async (id) =>
        id === 'exec-good' ? makeBilling('auth-tenant', 'host-expected') : null,
    });
    await app.ready();

    try {
      const missingReq = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: {
          requestId: 'r1',
          adapter: 'llm',
          method: 'complete',
          args: ['hi'],
          context: { namespaceId: 'spoofed-ns', hostId: 'host-expected', userId: 'spoofed-user' },
        },
      });
      expect(missingReq.statusCode).toBe(403);
      expect(missingReq.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      const unknownReq = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: {
          requestId: 'r2',
          adapter: 'llm',
          method: 'complete',
          args: ['hi'],
          context: { namespaceId: 'spoofed-ns', hostId: 'host-expected', executionRequestId: 'exec-missing' },
        },
      });
      expect(unknownReq.statusCode).toBe(403);
      expect(unknownReq.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      const hostMismatch = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: {
          requestId: 'r3',
          adapter: 'llm',
          method: 'complete',
          args: ['hi'],
          context: { namespaceId: 'auth-tenant', hostId: 'host-other', executionRequestId: 'exec-good' },
        },
      });
      expect(hostMismatch.statusCode).toBe(403);
      expect(hostMismatch.json().error.code).toBe('KB_AUTH_FORBIDDEN');
      expect(mockLlm.complete).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  // case: S-383.2
  it('scopes cache keys and storage paths by authoritative tenantId and hostId and rejects reserved keys and traversal', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app, {
      resolveExecutionBillingContext: async () => makeBilling('ns/a', 'host/1'),
    });
    await app.ready();

    try {
      // Supply a spoofed wire namespaceId to prove authoritativeBilling.tenantId wins.
      const context = { namespaceId: 'spoofed', hostId: 'host/1', executionRequestId: 'exec-scope' };
      const call = (adapter: string, method: string, args: unknown[]) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/internal/adapter-call',
          headers: { 'x-internal-secret': 'rest-route-internal-secret' },
          payload: { requestId: 'scope-test', adapter, method, args, context },
        });

      expect((await call('cache', 'set', ['greeting', 'hi', 60])).statusCode).toBe(200);
      expect(mockCache.set).toHaveBeenCalledWith('v1/host-ns:ns%2Fa/host:host%2F1/greeting', 'hi', 60);

      expect((await call('cache', 'get', ['greeting'])).statusCode).toBe(200);
      expect(mockCache.get).toHaveBeenCalledWith('v1/host-ns:ns%2Fa/host:host%2F1/greeting');

      expect((await call('cache', 'delete', ['greeting'])).statusCode).toBe(200);
      expect(mockCache.delete).toHaveBeenCalledWith('v1/host-ns:ns%2Fa/host:host%2F1/greeting');

      mockCache.get.mockClear();
      mockCache.set.mockClear();
      for (const badKey of ['auth:secret', 'sys__meta', 'bad\0key', '', 123]) {
        const res = await call('cache', 'get', [badKey]);
        expect(res.statusCode, String(badKey)).toBe(403);
        expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
      }
      expect(mockCache.get).not.toHaveBeenCalled();

      expect((await call('storage', 'read', ['/docs/readme.md'])).statusCode).toBe(200);
      expect(mockStorage.read).toHaveBeenCalledWith('v1/host-ns_ns%2Fa/host_host%2F1/docs/readme.md');

      expect((await call('storage', 'write', ['notes/a.txt', 'hello'])).statusCode).toBe(200);
      expect(mockStorage.write).toHaveBeenCalledWith('v1/host-ns_ns%2Fa/host_host%2F1/notes/a.txt', 'hello');

      mockStorage.read.mockClear();
      mockStorage.write.mockClear();
      for (const badPath of ['../secret', 'a/../secret', 'a\\b', 'a\0b', '/', '', 42]) {
        const res = await call('storage', 'read', [badPath]);
        expect(res.statusCode, String(badPath)).toBe(403);
        expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
      }
      expect(mockStorage.read).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('routes governed LLM calls through QuotaGovernanceEngine using authoritative billing context', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const quotaEngine = new QuotaGovernanceEngine({ docs, kv });
    await quotaEngine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'real-tenant',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'real-tenant',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100',
    });

    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app, {
      mode: 'secured',
      quotaEngine,
      resolveExecutionBillingContext: async () => makeBilling('real-tenant', 'host-1'),
    });
    await app.ready();

    try {
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: {
          requestId: 'q-ok',
          adapter: 'llm',
          method: 'complete',
          args: ['hello', { maxTokens: 50 }],
          context: { namespaceId: 'spoofed-ns', userId: 'spoofed-user', hostId: 'host-1', executionRequestId: 'exec-1' },
        },
      });
      expect(ok.statusCode).toBe(200);

      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: {
          requestId: 'q-denied',
          adapter: 'llm',
          method: 'complete',
          args: ['hello', { maxTokens: 200 }],
          context: { namespaceId: 'spoofed-ns', userId: 'spoofed-user', hostId: 'host-1', executionRequestId: 'exec-1' },
        },
      });
      expect(denied.statusCode).toBe(429);
      expect(denied.json().error.code).toBe('KB_QUOTA_EXCEEDED');
      expect(mockLlm.complete).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
