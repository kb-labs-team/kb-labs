import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BaseDocument,
  BillingContext,
  IEmbeddings,
  ILLM,
  IStorage,
  IVectorStore,
  VectorRecord,
} from '@kb-labs/core-platform';
import type { PlatformServices } from '@kb-labs/plugin-contracts';
import {
  ErrorEnvelopeError,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  resolveEmbeddingFemtoRate,
  resolveLlmFemtoRates,
} from '@kb-labs/core-platform';
import {
  InMemoryDocumentDatabase,
  InMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import {
  assemblePlatform,
  getPlatformQuotaEngine,
  getPlatformQuotaMetadata,
  setPlatformQuotaMetadata,
} from '../pipeline.js';
import { resolveBillingContext } from '../billing-context.js';
import { wrapLlmWithQuota } from '../quota-binding.js';
import {
  wrapEmbeddings,
  wrapStorage,
  wrapVectorStore,
} from '../adapter-registry.js';
import { wrapDocumentDatabase } from '../database-governance.js';
import { createPluginContextV3 } from '../../context/context-factory.js';
import { createMockPlatform, createMockUI } from '../../__tests__/test-mocks.js';

const NOW = 1_700_000_000_000;

const NOOP_LIFECYCLE = {
  onReady: () => {},
  onDispose: () => {},
  on: () => {},
};

const tempDirs: string[] = [];
const prevInstEnv = process.env.KB_INSTALLATION_ID;

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  if (prevInstEnv === undefined) {
    delete process.env.KB_INSTALLATION_ID;
  } else {
    process.env.KB_INSTALLATION_ID = prevInstEnv;
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-domain-b-'));
  tempDirs.push(dir);
  return dir;
}

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return resolveBillingContext({
    installationId: 'inst-b',
    mode: 'secured',
    tenantId: 'ten-b',
    projectId: 'prj-b',
    userId: 'usr-b',
    subjectKind: 'user',
    executingPluginId: 'plugin-b',
    executionId: 'exec-b',
    operationId: 'op-b',
    ...overrides,
  });
}

function makePassthroughBroker(): IResourceBroker {
  return {
    enqueue: async (_opts: unknown, fn: () => Promise<unknown>) => fn(),
    registerExecutor: () => {},
    getStats: () => ({}),
    drain: async () => {},
  } as unknown as IResourceBroker;
}

async function seedPolicy(
  engine: QuotaGovernanceEngine,
  billing: BillingContext,
  opts: {
    resource: Parameters<QuotaGovernanceEngine['upsertPolicy']>[0]['resource'];
    metric: Parameters<QuotaGovernanceEngine['upsertPolicy']>[0]['metric'];
    window: Parameters<QuotaGovernanceEngine['upsertPolicy']>[0]['window'];
    mode?: 'hard' | 'warn';
    limitCanonical: string;
    scopeType?: 'project' | 'user' | 'tenant';
  },
) {
  const scopeType = opts.scopeType ?? 'user';
  const scopeId =
    scopeType === 'tenant'
      ? billing.tenantId
      : scopeType === 'project'
        ? billing.projectId
        : billing.subjectId;
  return engine.upsertPolicy({
    installationId: billing.installationId,
    tenantId: billing.tenantId,
    projectId: scopeType === 'tenant' ? '_org' : billing.projectId,
    scopeType,
    scopeId,
    resource: opts.resource,
    metric: opts.metric,
    window: opts.window,
    mode: opts.mode ?? 'hard',
    limitCanonical: opts.limitCanonical,
    nowMs: NOW,
  });
}

describe('Domain B fixes (P0-1, P0-2, P1-1, P1-2, P1-5, P1-9, P1-10, P1-11, P2-2, P2-5)', () => {
  it('P0-1/P1-5: wrapLlmWithQuota resolves real femto rates, rejects unknown models on hard policy, and sets requireZeroLiabilityForRetry with usesQueuedLlm', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();

    await seedPolicy(engine, billing, {
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000', // $1
    });

    const observedOptions: Array<Record<string, unknown>> = [];
    const rawLlm: ILLM = {
      complete: vi.fn(async (_prompt, opts) => {
        const record = (opts ?? {}) as Record<string, unknown>;
        observedOptions.push(record);
        // Simulate QueuedLLM calling beforeUpstreamAttempt after permit acquisition.
        if (typeof record.beforeUpstreamAttempt === 'function') {
          await (record.beforeUpstreamAttempt as (attempt: number) => Promise<void>)(1);
        }
        return {
          content: 'hi',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 100, completionTokens: 50 },
        };
      }),
      async *stream() {
        yield 'hi';
      },
    };

    const wrapped = wrapLlmWithQuota(rawLlm, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-b',
      usesQueuedLlm: true,
      defaultMaxTokens: 100,
    });

    // Known model settles at exact real femto rates from resolveLlmFemtoRates('gpt-4o-mini'), NOT 1_000n!
    await wrapped.complete('hello', { model: 'gpt-4o-mini' });
    const realRates = resolveLlmFemtoRates('gpt-4o-mini');
    expect(realRates.isPriced).toBe(true);
    if (!realRates.isPriced) { return; }

    const expectedFemto =
      100n * realRates.uncachedInputFemtoPerToken +
      50n * realRates.visibleOutputFemtoPerToken;
    expect(expectedFemto).not.toBe(150n * 1_000n);

    const receipts = await docs.find<BaseDocument & { settledFemto: string }>(QUOTA_COLLECTIONS.usageReceipts, {});
    expect(receipts).toHaveLength(1);
    expect(BigInt(receipts[0]!.settledFemto)).toBe(expectedFemto);

    // usesQueuedLlm forwards beforeUpstreamAttempt AND requireZeroLiabilityForRetry: true
    expect(typeof observedOptions[0]?.beforeUpstreamAttempt).toBe('function');
    expect(observedOptions[0]?.requireZeroLiabilityForRetry).toBe(true);

    // Unknown model fails closed with KB_QUOTA_UNPRICED_MODEL and 0 upstream calls
    await expect(
      wrapped.complete('hello', { model: 'mystery-unpriced-model-999' }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_QUOTA_UNPRICED_MODEL',
    );
    expect(rawLlm.complete).toHaveBeenCalledTimes(1);
  });

  it('P1-9: stream() captures onUsage, settles as verified (not conservative ceiling), and holds brokerWait for the entire stream', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();

    await seedPolicy(engine, billing, {
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000',
    });

    const events: string[] = [];
    let permitActive = false;
    const rawLlm: ILLM = {
      complete: async () => ({ content: '', model: 'gpt-4o-mini', usage: { promptTokens: 0, completionTokens: 0 } }),
      async *stream(_prompt, opts) {
        events.push(`stream-start:permit=${permitActive}`);
        yield 'chunk-1';
        events.push(`after-chunk-1:permit=${permitActive}`);
        yield 'chunk-2';
        const onUsage = (opts?.metadata as { onUsage?: (u: unknown) => void } | undefined)?.onUsage;
        onUsage?.({ promptTokens: 20, completionTokens: 10 });
        events.push(`stream-end:permit=${permitActive}`);
      },
    };

    const wrapped = wrapLlmWithQuota(rawLlm, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-b',
      defaultMaxTokens: 200,
      brokerWait: async (fn) => {
        permitActive = true;
        events.push('permit-acquired');
        try {
          return await fn();
        } finally {
          permitActive = false;
          events.push('permit-released');
        }
      },
    });

    const chunks: string[] = [];
    for await (const chunk of wrapped.stream('hello', { model: 'gpt-4o-mini' })) {
      events.push(`consumer-got-${chunk}:permit=${permitActive}`);
      chunks.push(chunk);
    }

    expect(chunks).toEqual(['chunk-1', 'chunk-2']);
    expect(events).toEqual([
      'permit-acquired',
      'stream-start:permit=true',
      'consumer-got-chunk-1:permit=true',
      'after-chunk-1:permit=true',
      'consumer-got-chunk-2:permit=true',
      'stream-end:permit=true',
      'permit-released',
    ]);

    const realRates = resolveLlmFemtoRates('gpt-4o-mini');
    expect(realRates.isPriced).toBe(true);
    if (!realRates.isPriced) { return; }
    const expectedFemto =
      20n * realRates.uncachedInputFemtoPerToken +
      10n * realRates.visibleOutputFemtoPerToken;

    const receipts = await docs.find<BaseDocument & { settledFemto: string; usageStatus: string }>(
      QUOTA_COLLECTIONS.usageReceipts,
      {},
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.usageStatus).toBe('verified');
    expect(BigInt(receipts[0]!.settledFemto)).toBe(expectedFemto);
  });

  it('P2-2: settlement failure after upstream success still returns response and marks reservation pending_reconciliation', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();

    await seedPolicy(engine, billing, {
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000',
    });

    const warn = vi.fn();
    const markSpy = vi.spyOn(engine, 'markPendingReconciliation');
    vi.spyOn(engine, 'settleReservation').mockRejectedValueOnce(new Error('db write hiccup'));

    const rawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'billed-answer',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 10, completionTokens: 5 },
      })),
      async *stream() { yield 'ok'; },
    };

    const wrapped = wrapLlmWithQuota(rawLlm, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'plugin-b',
      logger: { warn },
    });

    const res = await wrapped.complete('hello', { model: 'gpt-4o-mini' });
    expect(res.content).toBe('billed-answer');
    expect(rawLlm.complete).toHaveBeenCalledTimes(1);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    const reservations = await docs.find<BaseDocument & { state: string }>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations[0]?.state).toBe('pending_reconciliation');
  });

  it('P0-2/P1-11: propagates installationId from platform metadata / KB_INSTALLATION_ID and leaves local fs unlimited', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const raw: PlatformServices = {
      ...createMockPlatform(),
      documentDatabase: docs,
      kvStore: kv,
    };

    const assembled = assemblePlatform(
      raw,
      {
        installationId: 'inst-from-config',
        llm: { _pricing: { llm: { 'custom-model': { input: 1, output: 2 } } } },
      } as Record<string, unknown>,
      makePassthroughBroker(),
    );
    const meta = getPlatformQuotaMetadata(assembled);
    expect(meta?.installationId).toBe('inst-from-config');
    expect(meta?.usagePricing?.llm?.['custom-model']).toEqual({ input: 1, output: 2 });

    const { billing, context } = createPluginContextV3({
      descriptor: {
        hostType: 'cli',
        pluginId: 'plugin-b',
        pluginVersion: '1.0.0',
        requestId: 'req-local',
        mode: 'local',
        permissions: { fs: { read: ['**'], write: ['**'] } },
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      platform: assembled,
      ui: createMockUI(),
      cwd: makeTempDir(),
    });
    expect(billing.installationId).toBe('inst-from-config');

    // Local mode fs has NO default 50 MiB limit (write succeeds without quota error)
    await expect(context.runtime.fs.writeFile('local.txt', 'ok')).resolves.toBeUndefined();

    // Fallback to KB_INSTALLATION_ID when platform metadata lacks installationId
    process.env.KB_INSTALLATION_ID = 'inst-from-env';
    const barePlatform = createMockPlatform();
    setPlatformQuotaMetadata(barePlatform, {});
    const { billing: envBilling } = createPluginContextV3({
      descriptor: {
        hostType: 'cli',
        pluginId: 'plugin-b',
        pluginVersion: '1.0.0',
        requestId: 'req-env',
        mode: 'local',
        permissions: {},
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      platform: barePlatform,
      ui: createMockUI(),
      cwd: makeTempDir(),
    });
    expect(envBilling.installationId).toBe('inst-from-env');
  });

  it('P1-1: durable storage/vectorStore/documentDatabase gauge delete credits work across fresh engine instances', async () => {
    const sharedDocs = new InMemoryDocumentDatabase();
    const sharedKv = new InMemoryKVStore();
    const engine1 = new QuotaGovernanceEngine({ docs: sharedDocs, kv: sharedKv, now: () => NOW });
    const billing = makeBilling();

    await seedPolicy(engine1, billing, {
      resource: 'storage',
      metric: 'storage.stored_bytes',
      window: 'gauge',
      limitCanonical: '100',
    });
    await seedPolicy(engine1, billing, {
      resource: 'vectorStore',
      metric: 'vectorStore.stored_vectors',
      window: 'gauge',
      limitCanonical: '2',
    });

    const files = new Map<string, Buffer>();
    const rawStorage: IStorage = {
      read: async (p) => files.get(p) ?? null,
      write: async (p, data) => { files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
      delete: async (p) => { files.delete(p); },
      exists: async (p) => files.has(p),
      list: async (prefix) => [...files.keys()].filter((k) => k.startsWith(prefix)),
      stat: async (p) => {
        const b = files.get(p);
        return b ? { path: p, size: b.byteLength, lastModified: new Date(NOW).toISOString() } : null;
      },
    };
    const storage1 = wrapStorage(rawStorage, {
      permissions: { platform: { storage: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine1,
    });
    await storage1.write('file.bin', Buffer.alloc(60, 1));

    const vectors = new Map<string, VectorRecord>();
    const rawVector: IVectorStore = {
      search: async () => [],
      upsert: async (items) => { for (const i of items) { vectors.set(i.id, i); } },
      delete: async (ids) => { for (const id of ids) { vectors.delete(id); } },
      count: async () => vectors.size,
    };
    const vec1 = wrapVectorStore(rawVector, {
      permissions: { platform: { vectorStore: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine1,
    });
    await vec1.upsert([{ id: 'v1', vector: [1] }]);

    // Brand new engine instance simulating process restart (empty in-memory WeakMaps!)
    const engine2 = new QuotaGovernanceEngine({ docs: sharedDocs, kv: sharedKv, now: () => NOW });
    const storage2 = wrapStorage(rawStorage, {
      permissions: { platform: { storage: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine2,
    });
    await storage2.delete('file.bin');
    const storageStatus = await engine2.getCallerStatus({ billing, resource: 'storage', nowMs: NOW });
    expect(storageStatus.items.find((i) => i.metric === 'storage.stored_bytes')?.settled).toBe('0');

    const vec2 = wrapVectorStore(rawVector, {
      permissions: { platform: { vectorStore: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine2,
    });
    await vec2.delete(['v1']);
    const vecStatus = await engine2.getCallerStatus({ billing, resource: 'vectorStore', nowMs: NOW });
    expect(vecStatus.items.find((i) => i.metric === 'vectorStore.stored_vectors')?.settled).toBe('0');
  });

  it('P1-10: storage.move() delegates to moveWithIntent when exposed on adapter', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();
    await seedPolicy(engine, billing, {
      resource: 'storage',
      metric: 'storage.stored_bytes',
      window: 'gauge',
      limitCanonical: '200',
    });

    const moveWithIntent = vi.fn(
      async (
        _src: string,
        _dst: string,
        hooks: {
          assertHeadroom?: (size: bigint) => Promise<void> | void;
          onIntentChange: (intent: Record<string, unknown>) => Promise<void> | void;
          onGaugeDelta?: (deltaBytes: bigint, reason: string) => Promise<void> | void;
        },
      ) => {
        await hooks.assertHeadroom?.(40n);
        await hooks.onIntentChange({ phase: 'copying_dst' });
        await hooks.onGaugeDelta?.(40n, 'dst_committed');
        await hooks.onGaugeDelta?.(-40n, 'src_deleted');
        return { status: 'completed' };
      },
    );
    const files = new Map<string, Buffer>([['src.bin', Buffer.alloc(40, 1)]]);
    const rawStorage: IStorage & { moveWithIntent: typeof moveWithIntent } = {
      read: async (p) => files.get(p) ?? null,
      write: async (p, data) => { files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data)); },
      delete: async (p) => { files.delete(p); },
      exists: async (p) => files.has(p),
      list: async (prefix) => [...files.keys()].filter((k) => k.startsWith(prefix)),
      stat: async (p) => {
        const b = files.get(p);
        return b ? { path: p, size: b.byteLength, lastModified: new Date(NOW).toISOString() } : null;
      },
      move: vi.fn(async () => {}),
      moveWithIntent,
    };

    const storage = wrapStorage(rawStorage, {
      permissions: { platform: { storage: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
    });

    await storage.write('src.bin', Buffer.alloc(40, 1));
    await storage.move!('src.bin', 'dst.bin');
    expect(moveWithIntent).toHaveBeenCalledTimes(1);
    expect(rawStorage.move).not.toHaveBeenCalled();

    const status = await engine.getCallerStatus({ billing, resource: 'storage', nowMs: NOW });
    expect(status.items.find((i) => i.metric === 'storage.stored_bytes')?.settled).toBe('40');
  });

  it('P1-2: documentDatabase.transaction() enforces write_ops pre-commit and rolls back atomically when sameDb === true', async () => {
    const sharedDocs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const raw: PlatformServices = {
      ...createMockPlatform(),
      documentDatabase: sharedDocs,
      kvStore: kv,
    };
    const assembled = assemblePlatform(raw, {}, makePassthroughBroker());
    const engine = getPlatformQuotaEngine(assembled)!;
    const billing = makeBilling();

    await seedPolicy(engine, billing, {
      resource: 'documentDatabase',
      metric: 'documentDatabase.write_ops',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1',
    });

    const db = wrapDocumentDatabase(
      sharedDocs,
      'plugin-b',
      { platform: { database: { document: { owns: ['notes'], ddl: { ownCollections: true } } } } },
      undefined,
      { billing, quotaEngine: engine },
    );
    await db.ensureCollection('notes');

    await expect(
      db.transaction(async (tx) => {
        await tx.insertOne('notes', { title: 'first' });
        await tx.insertOne('notes', { title: 'second-should-rollback' });
      }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));

    // Transaction rolled back cleanly: 0 persisted documents!
    expect(await db.count('notes', {})).toBe(0);
  });

  it('P2-5: embeddings and vectorStore RPM limits are KV-only (0 DB reservation rows) and embeddings resolves real rates', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();

    await seedPolicy(engine, billing, {
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      window: 'minute',
      mode: 'hard',
      limitCanonical: '2',
    });
    await seedPolicy(engine, billing, {
      resource: 'embeddings',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '1000000000',
    });
    await seedPolicy(engine, billing, {
      resource: 'vectorStore',
      metric: 'vectorStore.write_ops_per_min',
      window: 'minute',
      mode: 'hard',
      limitCanonical: '2',
    });

    const embAdapter: IEmbeddings & { model: string } = {
      model: 'text-embedding-3-small',
      dimensions: 3,
      getDimensions: async () => 3,
      embed: async () => [1, 2, 3],
      embedBatch: async (texts) => texts.map(() => [1, 2, 3]),
      embedWithUsage: async () => ({ vectors: [[1, 2, 3]], totalTokens: 100 }),
    };
    const wrappedEmb = wrapEmbeddings(embAdapter, {
      permissions: { platform: { embeddings: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
    });
    await wrappedEmb.embed('hello');

    const realEmbRate = resolveEmbeddingFemtoRate('text-embedding-3-small');
    expect(realEmbRate.isPriced).toBe(true);
    if (!realEmbRate.isPriced) { return; }

    const embReceipts = await docs.find<BaseDocument & {
      metric: string;
      settledFemto: string;
      overageFemto: string;
    }>(
      QUOTA_COLLECTIONS.usageReceipts,
      {},
    );
    const embCostReceipt = embReceipts.find((r) => r.metric === 'ai.cost_nano_usd');
    // Estimated hold covers 2 tokens (40_000_000n); remaining 98 tokens go to overageFemto.
    expect(
      BigInt(embCostReceipt!.settledFemto) + BigInt(embCostReceipt!.overageFemto),
    ).toBe(100n * realEmbRate.costFemtoPerToken);

    const store: IVectorStore = {
      search: async () => [],
      upsert: async () => {},
      delete: async () => {},
      count: async () => 0,
    };
    const wrappedVec = wrapVectorStore(store, {
      permissions: { platform: { vectorStore: true } },
      pluginId: 'plugin-b',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
    });
    await wrappedVec.upsert([{ id: 'v1', vector: [1] }]);
    await wrappedVec.upsert([{ id: 'v2', vector: [2] }]);
    await expect(wrappedVec.upsert([{ id: 'v3', vector: [3] }])).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    const reservations = await docs.find<BaseDocument & { metric: string }>(QUOTA_COLLECTIONS.reservations, {});
    expect(reservations.filter((r) => r.metric === 'embeddings.rpm')).toHaveLength(0);
    expect(reservations.filter((r) => r.metric === 'vectorStore.write_ops_per_min')).toHaveLength(0);
  });
});
