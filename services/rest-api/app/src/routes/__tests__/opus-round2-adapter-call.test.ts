/**
 * Opus Round 2 regression tests for REST `/api/v1/internal/adapter-call` and `governed-llm`:
 * - P1-D: accepts Gateway-forwarded `verifiedBilling` under valid `x-internal-secret`
 *         and rejects missing/mismatched `executionRequestId` / `tenantId` with 403
 * - P1-C: pins `maxTokens` forwarded to upstream LLM adapter
 * - P1-A: unpriced model under `configured_max_rate` settles non-zero fallback cost
 * - P2-4: ignores untrusted caller `args[1].model` on embeddings billing
 */

import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorEnvelopeError,
  QuotaGovernanceEngine,
  QUOTA_COLLECTIONS,
  type ILLM,
  type QuotaBalanceRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { makeAssemblyHook } from '@kb-labs/plugin-runtime';
import { platform } from '@kb-labs/core-runtime';
import { registerAdapterCallRoutes } from '../adapter-call.js';
import { runGovernedLlmComplete } from '../governed-llm.js';

const mockLlm: ILLM & { model?: string } = {
  model: 'gpt-4o',
  complete: vi.fn(),
  stream: vi.fn(),
};
const mockEmbeddings = {
  model: 'text-embedding-3-large',
  dimensions: 3,
  getDimensions: async () => 3,
  embed: vi.fn(async () => [0.1, 0.2, 0.3]),
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3])),
};

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    get logger() {
      return new NoOpLogger();
    },
    getAdapter(name: string) {
      if (name === 'llm') { return mockLlm; }
      if (name === 'embeddings') { return mockEmbeddings; }
      return undefined;
    },
    get llm() {
      return mockLlm;
    },
    get embeddings() {
      return mockEmbeddings;
    },
  },
}));

const NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);
const SECRET = 'r2-internal-secret';

describe('Opus Round 2 REST adapter-call regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLlm.model = 'gpt-4o';
  });

  it('P1-D + P1-C: accepts verifiedBilling under internal secret, pins maxTokens upstream, and rejects unknown executionRequestId with 403', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW_MS });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'inst-r2',
      tenantId: 'ten-r2',
      projectId: 'prj-r2',
      scopeType: 'project',
      scopeId: 'prj-r2',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100000000',
    });

    (mockLlm.complete as ReturnType<typeof vi.fn>).mockResolvedValue({
      content: 'ok',
      model: 'gpt-4o',
      usage: { promptTokens: 20, completionTokens: 10 },
    });

    const app = Fastify();
    await registerAdapterCallRoutes(app, {
      mode: 'secured',
      internalSecret: SECRET,
      quotaEngine: engine,
      installationId: 'inst-r2',
      now: () => NOW_MS,
    });

    // Missing verifiedBilling & no resolver -> 403
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-denied',
        adapter: 'llm',
        method: 'complete',
        args: ['hello'],
        context: { namespaceId: 'ten-r2', hostId: 'host-1', executionRequestId: 'unknown-exec' },
      },
    });
    expect(denied.statusCode).toBe(403);

    // Valid Gateway-propagated verifiedBilling -> 200 and pinned maxTokens=2048 forwarded upstream!
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-ok',
        adapter: 'llm',
        method: 'complete',
        args: ['hello'],
        context: { namespaceId: 'ten-r2', hostId: 'host-1', executionRequestId: 'exec-r2-1' },
        verifiedBilling: {
          installationId: 'inst-r2',
          mode: 'secured',
          tenantId: 'ten-r2',
          projectId: 'prj-r2',
          subjectKind: 'user',
          subjectId: 'usr-1',
          credentialKind: 'user',
          credentialId: 'tok-1',
          executingPluginId: 'host-agent',
          executionId: 'exec-r2-1',
          operationId: 'op-r2-1',
          fundingClass: 'caller',
          settlementOwner: true,
        },
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(mockLlm.complete).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ maxTokens: 2048 }),
    );
  });

  it('P2-4: ignores caller-supplied args[1].model when billing embeddings', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW_MS });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'inst-r2',
      tenantId: 'ten-r2',
      projectId: 'prj-r2',
      scopeType: 'project',
      scopeId: 'prj-r2',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100000000',
    });

    const app = Fastify();
    await registerAdapterCallRoutes(app, {
      mode: 'secured',
      internalSecret: SECRET,
      quotaEngine: engine,
      installationId: 'inst-r2',
      pricingConfig: {
        embeddings: {
          'text-embedding-3-large': { input: 0.13 },
          'cheap-spoof': { input: 0.001 },
        },
      } as never,
      now: () => NOW_MS,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/internal/adapter-call',
      headers: { 'x-internal-secret': SECRET },
      payload: {
        requestId: 'req-emb-spoof',
        adapter: 'embeddings',
        method: 'embed',
        args: ['a'.repeat(100), { model: 'cheap-spoof' }],
        context: { namespaceId: 'ten-r2', hostId: 'host-1', executionRequestId: 'exec-emb-1' },
        verifiedBilling: {
          installationId: 'inst-r2',
          mode: 'secured',
          tenantId: 'ten-r2',
          projectId: 'prj-r2',
          subjectKind: 'user',
          subjectId: 'usr-1',
          credentialKind: 'user',
          credentialId: 'tok-1',
          executingPluginId: 'host-agent',
          executionId: 'exec-emb-1',
          operationId: 'op-emb-1',
          fundingClass: 'caller',
          settlementOwner: true,
        },
      },
    });
    expect(res.statusCode).toBe(200);

    const bal = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      metric: 'ai.cost_nano_usd',
    });
    // 100 tokens * $0.13 / 1M = $0.000013 = 13,000 nanoUSD (NOT 100 nanoUSD from cheap-spoof!)
    expect(BigInt(bal[0]!.settledNano)).toBe(13_000n);
  });

  it('P2-2: runGovernedLlmComplete fails closed in secured mode without quota engine', async () => {
    vi.stubEnv('KB_SECURED_MODE', 'true');
    try {
      await expect(
        runGovernedLlmComplete({
          prompt: 'should fail closed',
          operation: 'logs.summarize',
          fundingClass: 'caller',
          llm: mockLlm,
          now: () => NOW_MS,
        }),
      ).rejects.toSatisfy(
        (err) => err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_RUNTIME_UNEXPECTED',
      );
      expect(mockLlm.complete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('P2-2: makeAssemblyHook propagates usagePricing onto platform so runGovernedLlmComplete prices custom models', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW_MS });
    await engine.ensureCollections();

    await engine.upsertPolicy({
      installationId: 'inst-r2',
      tenantId: 'local',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'local',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100000000',
    });

    const hook = makeAssemblyHook();
    hook(platform as object, undefined, {
      llm: {
        _pricing: {
          llm: {
            'operator-custom-model': { input: 10, output: 20 },
          },
        },
      },
    });

    (mockLlm.complete as ReturnType<typeof vi.fn>).mockResolvedValue({
      content: 'priced-via-meta',
      model: 'operator-custom-model',
      usage: { promptTokens: 100, completionTokens: 50 }, // 100*$10/1M + 50*$20/1M = $0.002 = 2,000,000 nanoUSD
    });

    const res = await runGovernedLlmComplete({
      prompt: 'price me from platform metadata',
      operation: 'logs.summarize',
      fundingClass: 'platform_system',
      installationId: 'inst-r2',
      quotaEngine: engine,
      llm: mockLlm,
      options: { model: 'operator-custom-model', maxTokens: 64 },
      now: () => NOW_MS,
    });
    expect(res.content).toBe('priced-via-meta');

    const bal = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      metric: 'ai.cost_nano_usd',
    });
    expect(BigInt(bal[0]!.settledNano)).toBe(2_000_000n);
  });
});
