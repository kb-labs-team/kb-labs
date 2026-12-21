import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
    complete: vi.fn(async () => ({ text: 'ok' })),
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

describe('REST internal adapter-call route authentication', () => {
  const previousSecret = process.env.GATEWAY_INTERNAL_SECRET;
  afterEach(() => {
    vi.clearAllMocks();
    if (previousSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
    else { process.env.GATEWAY_INTERNAL_SECRET = previousSecret; }
  });

  it('executes only when the caller supplies the route secret at the actual REST route', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app);
    await app.ready();

    try {
      const payload = {
        requestId: 'rest-route-auth-test',
        adapter: 'cache',
        method: 'get',
        args: ['rest-route-auth-test'],
        context: { namespaceId: 'test', hostId: 'test' },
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

  // case: S-383.2
  it('scopes cache keys and storage paths by (namespaceId, hostId) and rejects reserved keys and traversal', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app);
    await app.ready();

    try {
      const context = { namespaceId: 'ns/a', hostId: 'host/1' };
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

  it('enforces LLM/embeddings budget limits with 429 RATE_LIMITED when secured', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = 'rest-route-internal-secret';
    const prevRpm = process.env.KB_LLM_TENANT_RPM;
    const prevMaxTok = process.env.KB_LLM_MAX_TOKENS_PER_REQUEST;
    process.env.KB_LLM_TENANT_RPM = '1';
    process.env.KB_LLM_MAX_TOKENS_PER_REQUEST = '500';
    const app = Fastify({ logger: false });
    await registerAdapterCallRoutes(app);
    await app.ready();

    try {
      const makePayload = (namespaceId: string, args: unknown[]) => ({
        requestId: 'budget-test',
        adapter: 'llm',
        method: 'complete',
        args,
        context: { namespaceId, hostId: 'host-1' },
      });

      const overMax = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: makePayload('budget-ns-max', ['hello', { maxTokens: 9999 }]),
      });
      expect(overMax.statusCode).toBe(429);
      expect(overMax.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');

      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: makePayload('budget-ns-rpm', ['hello']),
      });
      expect(first.statusCode).toBe(200);

      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/internal/adapter-call',
        headers: { 'x-internal-secret': 'rest-route-internal-secret' },
        payload: makePayload('budget-ns-rpm', ['hello again']),
      });
      expect(second.statusCode).toBe(429);
      expect(second.json().error.code).toBe('KB_RUNTIME_RATE_LIMITED');
    } finally {
      await app.close();
      if (prevRpm === undefined) { delete process.env.KB_LLM_TENANT_RPM; }
      else { process.env.KB_LLM_TENANT_RPM = prevRpm; }
      if (prevMaxTok === undefined) { delete process.env.KB_LLM_MAX_TOKENS_PER_REQUEST; }
      else { process.env.KB_LLM_MAX_TOKENS_PER_REQUEST = prevMaxTok; }
    }
  });
});
