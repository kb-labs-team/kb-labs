/**
 * Opus Round 2 regression tests for plugin-runtime & core quota enforcement:
 * - P0-A: LLMRouter with tierMapping `adapter` authorizes dispatch and settles real femto_usd
 * - P1-A: unpriced model under `configured_max_rate` settles actualTokens * fallbackFemtoPerToken
 * - P1-B / P2-2 / P2-3: embeddings model forwarding, UTF-8 byte ceiling, and dual-reservation release
 * - P1-E: documentDatabase updateOne does not shrink stored_bytes gauge to patch size
 * - P1-F: project/tenant/user burst limits enforce against concrete scope keys across callers
 */

import { describe, expect, it, vi } from 'vitest';
import {
  AnalyticsEmbeddings,
  AnalyticsLLM,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  createPIIRedactionLLM,
  isQuotaExceededError,
  type BaseDocument,
  type BillingContext,
  type IEmbeddings,
  type ILLM,
  type QuotaBalanceRecord,
  type QuotaReservationRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase, InMemoryKVStore } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  InMemoryRateLimitBackend,
  QueuedEmbeddings,
  ResourceBroker,
  createQueuedLLM,
} from '@kb-labs/core-resource-broker';
import { LLMRouter } from '@kb-labs/llm-router';
import { resolveBillingContext, type ResolveBillingContextInput } from '../billing-context.js';
import { wrapLlmWithQuota } from '../quota-binding.js';
import { wrapEmbeddings } from '../adapter-registry.js';
import { wrapDocumentDatabase } from '../database-governance.js';
import { makeAssemblyHook } from '../assembly-hook.js';
import { getPlatformQuotaEngine, getPlatformQuotaMetadata } from '../pipeline.js';

const NOW = Date.UTC(2027, 0, 15, 12, 0, 0);
const NOOP_LIFECYCLE = { onReady: () => {}, onDispose: () => {}, on: () => {} };

function makeBilling(overrides: Partial<ResolveBillingContextInput> = {}): BillingContext {
  return resolveBillingContext({
    installationId: 'inst-r2',
    mode: 'secured',
    tenantId: 'ten-r2',
    projectId: 'prj-r2',
    userId: 'usr-a',
    subjectKind: 'user',
    executingPluginId: 'plugin-r2',
    executionId: 'exec-r2',
    operationId: 'op-r2',
    ...overrides,
  });
}

describe('Opus Round 2 plugin-runtime & ledger regressions', () => {
  it('P0-A: LLMRouter tierMapping adapterLoader authorizes dispatch and settles complete(), stream(), and chatWithTools()', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100000000', // $0.10
    });

    const analytics = { track: vi.fn(async () => {}), flush: vi.fn(async () => {}) };
    const defaultRawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'default',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 10, completionTokens: 10 },
      })),
      stream: async function* () { yield 'default'; },
    };

    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    broker.register('llm', {
      rateLimits: 'openai-tier-1',
      maxRetries: 1,
      timeout: 5000,
      executor: async (_op, args) => defaultRawLlm.complete(args[0] as string, args[1] as never),
    });
    const queuedDefaultLlm = createQueuedLLM(broker, defaultRawLlm);

    const routedRaw: ILLM = {
      complete: vi.fn(async () => ({
        content: 'routed',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 100, completionTokens: 50 },
      })),
      stream: async function* (_prompt, opts) {
        yield 'hi ';
        const cb = (opts as { onUsage?: (u: unknown) => void } | undefined)?.onUsage;
        cb?.({ promptTokens: 80, completionTokens: 20 });
        yield 'there';
      },
      chatWithTools: vi.fn(async () => ({
        content: 'tool-reply',
        model: 'gpt-4o-mini',
        toolCalls: [],
        stopReason: 'stop' as const,
        usage: { promptTokens: 60, completionTokens: 40 },
      })),
    };

    // Match production ADAPTER_REGISTRY.llm.routerFactory (NO createQueuedLLM wrapping tier adapters).
    const router = new LLMRouter(queuedDefaultLlm, {
      defaultTier: 'small',
      tierMapping: {
        small: [{ model: 'gpt-4o-mini', adapter: '@kb-labs/adapters-vibeproxy', priority: 1 }],
      },
      adapterLoader: async () => new AnalyticsLLM(routedRaw, analytics as never),
    });

    const bound = wrapLlmWithQuota(router, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-r2',
      usesQueuedLlm: true, // Even when caller asserts usesQueuedLlm=true, unqueued router adapter MUST dispatch!
      defaultMaxTokens: 128,
      now: () => NOW,
    });

    // complete()
    const res1 = await bound.complete('hello router', { maxTokens: 64 });
    expect(res1.content).toBe('routed');

    // stream()
    const chunks: string[] = [];
    for await (const chunk of bound.stream('stream router', { maxTokens: 64 })) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('hi there');

    // chatWithTools()
    const res3 = await bound.chatWithTools!([{ role: 'user', content: 'tool' }], {
      tools: [],
      maxTokens: 64,
    });
    expect(res3.content).toBe('tool-reply');

    // resolveAdapter() path MUST hit the tier adapter directly, NEVER the default broker executor.
    const resolved = await (
      bound as unknown as {
        resolveAdapter: () => Promise<{ adapter: ILLM; model: string }>;
      }
    ).resolveAdapter();
    const res4 = await resolved.adapter.complete('via resolveAdapter', {
      model: resolved.model,
      maxTokens: 32,
    });
    expect(res4.content).toBe('routed');
    expect(defaultRawLlm.complete).not.toHaveBeenCalled();
    expect(routedRaw.complete).toHaveBeenCalledTimes(2);
    expect(routedRaw.chatWithTools).toHaveBeenCalledTimes(1);

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations).toHaveLength(4);
    for (const r of reservations) {
      expect(r.state).toBe('settled');
    }

    const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {});
    expect(balances.length).toBeGreaterThan(0);
    const totalChargedFemto =
      BigInt(balances[0]!.settledNano) * 1_000_000n + BigInt(balances[0]!.fractionalCarryFemto);
    expect(totalChargedFemto).toBeGreaterThan(0n);
  });

  it('P2-1: PIIRedactionLLM without broker still dispatches and settles under wrapLlmWithQuota', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '100000000',
    });

    const rawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'pii-safe reply',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 25, completionTokens: 15 },
      })),
      stream: async function* () {},
    };

    const piiWrapped = createPIIRedactionLLM(rawLlm, { enabled: true });
    expect((piiWrapped as { hasQueuedBroker?: boolean }).hasQueuedBroker).toBe(false);

    const bound = wrapLlmWithQuota(piiWrapped, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-r2',
      usesQueuedLlm: true,
      defaultMaxTokens: 64,
      now: () => NOW,
    });

    const res = await bound.complete('hello pii wrapper', {
      model: 'gpt-4o-mini',
      maxTokens: 32,
    });
    expect(res.content).toBe('pii-safe reply');

    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations).toHaveLength(1);
    expect(reservations[0]!.state).toBe('settled');
  });

  it('P1-A: unpriced model under configured_max_rate settles non-zero fallback cost and trips hard cap', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '5000000', // $0.005
      unpricedModelPolicy: 'configured_max_rate',
      maxFallbackRatePer1MUsd: '20', // $20 / 1M tokens -> 20,000,000 femto/token
    });

    const rawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'ok',
        model: 'custom-unpriced-xyz',
        usage: { promptTokens: 100, completionTokens: 100 }, // 200 tokens * $20/1M = $0.004
      })),
      stream: async function* () {},
    };

    const bound = wrapLlmWithQuota(rawLlm, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-r2',
      defaultMaxTokens: 10,
      now: () => NOW,
    });

    await bound.complete('hi', { model: 'custom-unpriced-xyz', maxTokens: 10 });

    const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {});
    const totalChargedFemto =
      BigInt(balances[0]!.settledNano) * 1_000_000n +
      BigInt(balances[0]!.fractionalCarryFemto) +
      BigInt(balances[0]!.providerMismatchDebtFemto);
    expect(totalChargedFemto).toBe(4_000_000n * 1_000_000n); // $0.004 strictly charged (settled + mismatch debt), never 0!

    // Second call needs > $0.001 remaining and MUST fail with KB_QUOTA_EXCEEDED.
    await expect(
      bound.complete('second call exceeds remaining budget', {
        model: 'custom-unpriced-xyz',
        maxTokens: 10,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));
  });

  it('P1-B + P2-2 + P2-3: QueuedEmbeddings + AnalyticsEmbeddings expose model, use byte ceiling, and release tokens on cost reject', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'embeddings',
      metric: 'embeddings.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000',
    });
    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1', // tiny 1 nanoUSD budget so cost admission rejects
    });

    const rawEmb: IEmbeddings & { model: string } = {
      model: 'text-embedding-3-small',
      dimensions: 3,
      getDimensions: async () => 3,
      embed: async () => [0.1, 0.2, 0.3],
      embedBatch: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
    };
    const analytics = { track: vi.fn(async () => {}), flush: vi.fn(async () => {}) };
    const broker = {
      enqueue: async (_req: unknown) => ({ success: true, data: { vectors: [[0.1, 0.2, 0.3]], totalTokens: 5 } }),
    };
    const stacked = new AnalyticsEmbeddings(
      new QueuedEmbeddings(broker as never, rawEmb),
      analytics as never,
    );
    expect(stacked.model).toBe('text-embedding-3-small');

    const wrapped = wrapEmbeddings(stacked, {
      permissions: { platform: { embeddings: true } },
      pluginId: 'plugin-r2',
      lifecycle: NOOP_LIFECYCLE,
      quotaEngine: engine,
      billing,
    });

    await expect(wrapped.embed('hello world embedding')).rejects.toSatisfy((err) =>
      isQuotaExceededError(err),
    );

    // Tokens reservation must be released (NOT stuck in pending_reconciliation / held).
    const reservations = await docs.find<QuotaReservationRecord>(QUOTA_COLLECTIONS.reservations, {
      metric: 'embeddings.tokens',
    });
    for (const r of reservations) {
      expect(r.state).toBe('released');
    }
    const tokBal = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      metric: 'embeddings.tokens',
    });
    expect(tokBal[0]?.heldFemto ?? '0').toBe('0');
    expect(tokBal[0]?.settledNano ?? '0').toBe('0');
  });

  it('P1-E: documentDatabase updateOne preserves full document stored_bytes gauge instead of shrinking to patch size', async () => {
    const rawDocs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs: rawDocs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
      resource: 'documentDatabase',
      metric: 'documentDatabase.stored_bytes',
      window: 'gauge',
      mode: 'hard',
      limitCanonical: String(100 * 1024),
    });

    const db = wrapDocumentDatabase(
      rawDocs,
      'plugin-r2',
      { platform: { database: { document: { owns: ['items'] } } } },
      undefined,
      { billing, quotaEngine: engine },
    );

    const bigPayload = 'x'.repeat(20_000);
    await db.insertOne('items', { id: 'doc-1', data: bigPayload, flag: 0 });
    await db.updateOne<BaseDocument & { flag: number }>('items', { id: 'doc-1' }, { $set: { flag: 1 } });

    const bal = await rawDocs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
      metric: 'documentDatabase.stored_bytes',
    });
    expect(BigInt(bal[0]!.settledNano)).toBeGreaterThanOrEqual(20_000n);
  });

  it('P1-F: project burst limit enforces across two users; user burst limit isolates User A from User B', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, logger: new NoOpLogger(), now: () => NOW });
    await engine.ensureCollections();

    const userA = makeBilling({ userId: 'user-a', operationId: 'op-a' });
    const userB = makeBilling({ userId: 'user-b', operationId: 'op-b' });

    await engine.upsertPolicy({
      installationId: userA.installationId,
      tenantId: userA.tenantId,
      projectId: userA.projectId,
      scopeType: 'project',
      scopeId: userA.projectId,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      window: 'minute',
      mode: 'hard',
      limitCanonical: '2',
    });

    // User A call 1 + User B call 2 share the project burst bucket.
    await engine.enforceMatchingBurstLimits({
      billing: userA,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      nowMs: NOW,
    });
    await engine.enforceMatchingBurstLimits({
      billing: userB,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      nowMs: NOW,
    });
    // Third call from either user MUST be rejected.
    await expect(
      engine.enforceMatchingBurstLimits({
        billing: userA,
        resource: 'embeddings',
        metric: 'embeddings.rpm',
        nowMs: NOW,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));

    // Separate user-scoped burst limit isolates User C from User D.
    const userC = makeBilling({ projectId: 'prj-user-iso', userId: 'user-c', operationId: 'op-c' });
    const userD = makeBilling({ projectId: 'prj-user-iso', userId: 'user-d', operationId: 'op-d' });
    await engine.upsertPolicy({
      installationId: userC.installationId,
      tenantId: userC.tenantId,
      projectId: userC.projectId,
      scopeType: 'user',
      scopeId: userC.subjectId,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      window: 'minute',
      mode: 'hard',
      limitCanonical: '1',
    });
    await engine.enforceMatchingBurstLimits({
      billing: userC,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      nowMs: NOW,
    });
    await expect(
      engine.enforceMatchingBurstLimits({
        billing: userC,
        resource: 'embeddings',
        metric: 'embeddings.rpm',
        nowMs: NOW,
      }),
    ).rejects.toSatisfy((err) => isQuotaExceededError(err));
    // User D is unaffected by User C's per-user limit.
    await expect(
      engine.enforceMatchingBurstLimits({
        billing: userD,
        resource: 'embeddings',
        metric: 'embeddings.rpm',
        nowMs: NOW,
      }),
    ).resolves.toBeUndefined();
  });

  it('makeAssemblyHook propagates QuotaGovernanceEngine and PlatformQuotaMetadata onto raw platform', () => {
    const rawDocs = new InMemoryDocumentDatabase();
    const rawKv = new InMemoryKVStore();
    const rawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'ok',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 1, completionTokens: 1 },
      })),
      stream: async function* () { yield 'ok'; },
    };
    const raw = {
      documentDatabase: rawDocs,
      kvStore: rawKv,
      llm: rawLlm,
      logger: new NoOpLogger(),
    };
    const hook = makeAssemblyHook();
    const assembled = hook(raw, undefined, { llm: { model: 'gpt-4o-mini' } });

    const engineOnAssembled = getPlatformQuotaEngine(assembled);
    const engineOnRaw = getPlatformQuotaEngine(raw);
    expect(engineOnAssembled).toBeDefined();
    expect(engineOnRaw).toBe(engineOnAssembled);

    const metaOnAssembled = getPlatformQuotaMetadata(assembled);
    const metaOnRaw = getPlatformQuotaMetadata(raw);
    expect(metaOnAssembled).toBeDefined();
    expect(metaOnRaw).toBe(metaOnAssembled);
    expect(metaOnRaw?.llmModel).toBe('gpt-4o-mini');
  });
});
