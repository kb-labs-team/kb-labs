/**
 * Integration tests for AI Gateway LLM endpoint.
 *
 * Covers:
 *   POST /api/v1/llm/chat/completions
 *     - 401 without auth
 *     - 400 with invalid body
 *     - 400 with invalid tier
 *     - 503 when LLM not available
 *     - 200 non-streaming completion (simple complete)
 *     - 200 non-streaming with tool calls (chatWithTools)
 *     - 200 streaming (SSE format)
 *     - 500 on LLM error
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ICache, ILLM, LLMResponse, LLMToolCallResponse } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { QuotaGovernanceEngine, QUOTA_COLLECTIONS, type QuotaReservationRecord } from '@kb-labs/core-platform';
import type { JwtConfig, PlatformAppRecord, PlatformAppsStore } from '@kb-labs/gateway-auth';
import { hashHostToken } from '@kb-labs/gateway-core';
import { createAuthMiddleware, isPlatformAppAllowedRoute } from '../auth/middleware.js';
import { registerLLMGatewayRoutes } from '../llm/routes.js';

// ── Mocks ─────────────────────────────────────────────────────────────────

// Mock platform singleton — must be before import
const mockLLM: ILLM & { chatWithTools: any } = {
  complete: vi.fn(),
  stream: vi.fn(),
  chatWithTools: vi.fn(),
};

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get llm() { return mockLLM; },
  },
}));

const makeCache = (): ICache => new InMemoryCache();

const noopLogger = new NoOpLogger();

const stubJwtConfig: JwtConfig = { secret: 'test-secret' };

// Seed a static token so we can authenticate requests
const TEST_TOKEN = 'test-llm-token';
const TEST_AUTH_HEADER = `Bearer ${TEST_TOKEN}`;

// ── Test app builder ──────────────────────────────────────────────────────

async function buildApp(): Promise<{ app: FastifyInstance; cache: ICache }> {
  const cache = makeCache();

  // Seed machine token for auth (SHA-256 verifier cache key)
  await cache.set(`host:token:${hashHostToken(TEST_TOKEN)}`, {
    hostId: 'host-test',
    namespaceId: 'ns-test',
  });

  const app = Fastify({ logger: false });

  await app.register(async function scope(s) {
    s.addHook('onRequest', createAuthMiddleware(cache, stubJwtConfig));
    registerLLMGatewayRoutes(s as any, noopLogger);
  });

  await app.ready();
  return { app, cache };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function makeCompletionPayload(overrides: Record<string, unknown> = {}) {
  return {
    model: 'medium',
    messages: [{ role: 'user', content: 'Hello' }],
    ...overrides,
  };
}

const MOCK_LLM_RESPONSE: LLMResponse = {
  content: 'Hello! How can I help?',
  usage: { promptTokens: 10, completionTokens: 8 },
  model: 'gpt-4o',
};

const MOCK_TOOL_CALL_RESPONSE: LLMToolCallResponse = {
  content: '',
  usage: { promptTokens: 15, completionTokens: 20 },
  model: 'gpt-4o',
  toolCalls: [
    {
      id: 'call_abc123',
      name: 'get_weather',
      input: { location: 'Moscow' },
    },
  ],
  stopReason: 'tool_use',
};

// ── Tests ─────────────────────────────────────────────────────────────────

describe('POST /api/v1/llm/chat/completions', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    const result = await buildApp();
    app = result.app;
  });

  afterEach(async () => {
    await app.close();
  });

  // ── Auth ──────────────────────────────────────────────────────────────

  it('returns 401 without auth token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: makeCompletionPayload(),
    });

    expect(res.statusCode).toBe(401);
  });

  // ── Validation ────────────────────────────────────────────────────────

  it('returns 400 with empty body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.type).toBe('invalid_request_error');
  });

  it('returns 400 with invalid tier', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({ model: 'gpt-4o' }), // literal model name, not tier
    });

    expect(res.statusCode).toBe(400);
  });

  it('returns 400 with no messages', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({ messages: [] }),
    });

    expect(res.statusCode).toBe(400);
  });

  // ── Non-streaming completion ──────────────────────────────────────────

  it('returns 200 with OpenAI-compatible response (non-streaming)', async () => {
    (mockLLM.complete as any).mockResolvedValue(MOCK_LLM_RESPONSE);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload(),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    // OpenAI format checks
    expect(body.object).toBe('chat.completion');
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.model).toBe('medium'); // tier, not concrete model
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0].message.role).toBe('assistant');
    expect(body.choices[0].message.content).toBe('Hello! How can I help?');
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(body.usage.prompt_tokens).toBe(10);
    expect(body.usage.completion_tokens).toBe(8);
    expect(body.usage.total_tokens).toBe(18);
  });

  it('passes temperature and max_tokens to LLM', async () => {
    (mockLLM.complete as any).mockResolvedValue(MOCK_LLM_RESPONSE);

    await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({ temperature: 0.5, max_tokens: 100 }),
    });

    expect(mockLLM.complete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        temperature: 0.5,
        maxTokens: 100,
      }),
    );
  });

  it('extracts system prompt from messages', async () => {
    (mockLLM.complete as any).mockResolvedValue(MOCK_LLM_RESPONSE);

    await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'Hi' },
        ],
      }),
    });

    expect(mockLLM.complete).toHaveBeenCalledWith(
      'Hi',
      expect.objectContaining({ systemPrompt: 'You are helpful.' }),
    );
  });

  // ── Tool calling ──────────────────────────────────────────────────────

  it('returns tool_calls in OpenAI format when LLM requests tools', async () => {
    (mockLLM.chatWithTools as any).mockResolvedValue(MOCK_TOOL_CALL_RESPONSE);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather for a location',
              parameters: { type: 'object', properties: { location: { type: 'string' } } },
            },
          },
        ],
      }),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.choices[0].finish_reason).toBe('tool_calls');
    expect(body.choices[0].message.tool_calls).toHaveLength(1);
    expect(body.choices[0].message.tool_calls[0]).toEqual({
      id: 'call_abc123',
      type: 'function',
      function: {
        name: 'get_weather',
        arguments: '{"location":"Moscow"}',
      },
    });
  });

  // ── Streaming ─────────────────────────────────────────────────────────

  it('returns SSE stream with correct format', async () => {
    // Mock stream as async iterable
    const chunks = ['Hello', ', ', 'world', '!'];
    (mockLLM.stream as any).mockReturnValue(
      (async function* () {
        for (const c of chunks) {yield c;}
      })(),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({ stream: true }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');

    // Parse SSE events
    const lines = res.body.split('\n').filter((l) => l.startsWith('data: '));
    const events = lines.map((l) => l.replace('data: ', ''));

    // First event: role chunk
    const first = JSON.parse(events[0]!);
    expect(first.object).toBe('chat.completion.chunk');
    expect(first.choices[0].delta.role).toBe('assistant');

    // Middle events: content chunks
    const contentChunks = events
      .slice(1, -2) // skip first (role) and last two (finish + [DONE])
      .map((e) => JSON.parse(e));
    const streamedText = contentChunks.map((c) => c.choices[0].delta.content).join('');
    expect(streamedText).toBe('Hello, world!');

    // Last JSON event: finish chunk
    const finish = JSON.parse(events[events.length - 2]!);
    expect(finish.choices[0].finish_reason).toBe('stop');

    // Final: [DONE] sentinel
    expect(events[events.length - 1]).toBe('[DONE]');
  });

  // ── Error handling ────────────────────────────────────────────────────

  it('returns 500 when LLM throws', async () => {
    (mockLLM.complete as any).mockRejectedValue(new Error('Provider timeout'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload(),
    });

    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error.type).toBe('server_error');
  });

  // ── Tiers ─────────────────────────────────────────────────────────────

  it('accepts all valid tiers: small, medium, large', async () => {
    (mockLLM.complete as any).mockResolvedValue(MOCK_LLM_RESPONSE);

    for (const tier of ['small', 'medium', 'large']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/llm/chat/completions',
        headers: { authorization: TEST_AUTH_HEADER },
        payload: makeCompletionPayload({ model: tier }),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().model).toBe(tier);
    }
  });

  it('settles quota reservation on mid-stream error after headers sent and rejects kbl_pat_* with 403 KB_AUTH_FORBIDDEN', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const quotaEngine = new QuotaGovernanceEngine({ docs, kv });
    await quotaEngine.upsertPolicy({
      installationId: 'inst-test',
      tenantId: 'ns-test',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ns-test',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '10000',
    });

    const cache = makeCache();
    await cache.set(`host:token:${hashHostToken(TEST_TOKEN)}`, { hostId: 'host-test', namespaceId: 'ns-test' });
    const meteredApp = Fastify({ logger: false });
    await meteredApp.register(async (s) => {
      s.addHook('onRequest', createAuthMiddleware(cache, stubJwtConfig));
      registerLLMGatewayRoutes(s as any, noopLogger, {
        authEnabled: true,
        quotaEngine,
        installationId: 'inst-test',
      });
    });
    await meteredApp.ready();

    (mockLLM.stream as any).mockReturnValueOnce((async function* () {
      yield 'hello world!';
      throw new Error('secret upstream stack detail');
    })());

    const res = await meteredApp.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({
        stream: true,
        messages: [
          {
            role: 'assistant',
            content: 'Calling tool',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{"a":"1234567890"}' } }],
          },
          { role: 'user', content: 'Hi' },
        ],
        tools: [{ type: 'function', function: { name: 'fn', description: 'desc', parameters: { type: 'object' } } }],
      }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Upstream LLM stream error');
    expect(res.body).not.toContain('secret upstream stack detail');
    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations).toHaveLength(1);
    // P1-4: mid-stream errors after headers sent MUST enter pending_reconciliation (never release/guess settled).
    expect(reservations[0]?.state).toBe('pending_reconciliation');

    // PAT denial check
    const patApp = Fastify({ logger: false });
    await patApp.register(async (s) => {
      s.addHook('onRequest', async (req) => {
        req.authContext = {
          type: 'user',
          source: 'api-token',
          userId: 'u-pat',
          namespaceId: 'ns-test',
          tier: 'free',
          permissions: ['*'],
        };
      });
      registerLLMGatewayRoutes(s as any, noopLogger, {
        authEnabled: true,
        quotaEngine,
        installationId: 'inst-test',
      });
    });
    await patApp.ready();
    const patRes = await patApp.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: makeCompletionPayload(),
    });
    expect(patRes.statusCode).toBe(403);
    expect(patRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    await patApp.close();
    await meteredApp.close();
  });

  it('returns OpenAI-compatible 429 insufficient_quota with kbErrorEnvelope when quota exceeded', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const quotaEngine = new QuotaGovernanceEngine({ docs, kv });
    await quotaEngine.upsertPolicy({
      installationId: 'inst-test',
      tenantId: 'ns-test',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ns-test',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '10',
    });

    const cache = makeCache();
    await cache.set(`host:token:${hashHostToken(TEST_TOKEN)}`, { hostId: 'host-test', namespaceId: 'ns-test' });
    const app429 = Fastify({ logger: false });
    await app429.register(async (s) => {
      s.addHook('onRequest', createAuthMiddleware(cache, stubJwtConfig));
      registerLLMGatewayRoutes(s as any, noopLogger, {
        authEnabled: true,
        quotaEngine,
        installationId: 'inst-test',
      });
    });
    await app429.ready();

    const res = await app429.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      headers: { authorization: TEST_AUTH_HEADER },
      payload: makeCompletionPayload({ stream: true, max_tokens: 50 }),
    });
    expect(res.statusCode).toBe(429);
    expect(res.headers['content-type']).toContain('application/json');
    const body = res.json();
    expect(body.error.type).toBe('insufficient_quota');
    expect(body.error.code).toBe('KB_QUOTA_EXCEEDED');
    expect(body.kbErrorEnvelope.code).toBe('KB_QUOTA_EXCEEDED');
    expect(mockLLM.stream).not.toHaveBeenCalled();

    await app429.close();
  });

  it('enforces PlatformApp active revocation in tx_dispatch (reserved -> released, 401, 0 upstream) and model grants', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const quotaEngine = new QuotaGovernanceEngine({ docs, kv });
    await quotaEngine.upsertPolicy({
      installationId: 'inst-app',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      scopeType: 'app',
      scopeId: 'app-1',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '10000',
    });

    // Expose concrete model on mockLLM
    (mockLLM as unknown as { model?: string }).model = 'gpt-4o-mini';

    let callCount = 0;
    const baseAppRecord: PlatformAppRecord = {
      appId: 'app-1',
      name: 'test-app',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      manifestPermissions: { platform: { llm: { models: ['gpt-4o-mini'] } } },
      createdBy: 'u-1',
      issuedAt: 1000,
    };
    const mockStore = {
      findActiveById: vi.fn(async () => {
        callCount += 1;
        // First lookup in route passes; second lookup inside tx_dispatch sees revoked!
        return callCount === 1 ? baseAppRecord : null;
      }),
    } as unknown as PlatformAppsStore;

    const appWithApp = Fastify({ logger: false });
    await appWithApp.register(async (s) => {
      s.addHook('onRequest', async (req) => {
        req.authContext = {
          type: 'machine',
          source: 'platform-app',
          userId: 'app-1',
          appId: 'app-1',
          namespaceId: 'ten-1',
          projectId: 'prj-1',
          tier: 'free',
          permissions: [],
        };
      });
      registerLLMGatewayRoutes(s as any, noopLogger, {
        authEnabled: true,
        quotaEngine,
        platformApps: mockStore,
        installationId: 'inst-app',
      });
    });
    await appWithApp.ready();

    const revokedRes = await appWithApp.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: makeCompletionPayload({ stream: true, max_tokens: 50 }),
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(mockLLM.stream).not.toHaveBeenCalled();
    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.state).toBe('released');

    // Model grant mismatch -> 403, 0 upstream
    (mockLLM as unknown as { model?: string }).model = 'gpt-4o';
    callCount = 0;
    const deniedModelRes = await appWithApp.inject({
      method: 'POST',
      url: '/api/v1/llm/chat/completions',
      payload: makeCompletionPayload({ max_tokens: 50 }),
    });
    expect(deniedModelRes.statusCode).toBe(403);
    expect(deniedModelRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(mockLLM.complete).not.toHaveBeenCalled();

    delete (mockLLM as unknown as { model?: string }).model;
    await appWithApp.close();
  });

  it('matches PlatformApp allowed routes with exact HTTP method + path', () => {
    expect(isPlatformAppAllowedRoute('POST', '/api/v1/llm/chat/completions')).toBe(true);
    expect(isPlatformAppAllowedRoute('GET', '/api/v1/llm/chat/completions')).toBe(false);
    expect(isPlatformAppAllowedRoute('GET', '/platform/v1/quotas/self')).toBe(true);
    expect(isPlatformAppAllowedRoute('POST', '/platform/v1/quotas/self')).toBe(false);
    expect(isPlatformAppAllowedRoute('GET', '/platform/v1/quotas/admin')).toBe(false);
    expect(isPlatformAppAllowedRoute('POST', '/platform/v1/llm/complete')).toBe(true);
    expect(isPlatformAppAllowedRoute('POST', '/telemetry/v1/events')).toBe(true);
    expect(isPlatformAppAllowedRoute('GET', '/api/v1/admin/users')).toBe(false);
    expect(isPlatformAppAllowedRoute('GET', '/api/v1/projects/p1')).toBe(false);
    expect(isPlatformAppAllowedRoute('POST', '/auth/tokens')).toBe(false);
    expect(isPlatformAppAllowedRoute('POST', '/api/v1/execute')).toBe(false);
  });
});
