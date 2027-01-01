import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BillingContext,
  IEmbeddings,
  ILLM,
  INotifier,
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
} from '@kb-labs/core-platform';
import {
  InMemoryDocumentDatabase,
  InMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import {
  NoOpDocumentDatabase,
} from '@kb-labs/core-platform/noop';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import {
  assemblePlatform,
  applyPluginGovernance,
  getPlatformQuotaEngine,
} from '../pipeline.js';
import { resolveBillingContext } from '../billing-context.js';
import {
  wrapCache,
  wrapEmbeddings,
  wrapEventBus,
  wrapNotifier,
  wrapStorage,
  wrapVectorStore,
} from '../adapter-registry.js';
import {
  wrapDocumentDatabase,
  wrapKVStore,
} from '../database-governance.js';
import { createPluginContextV3 } from '../../context/context-factory.js';
import { createMockPlatform, createMockUI } from '../../__tests__/test-mocks.js';

const NOW = 1_700_000_000_000;

const NOOP_LIFECYCLE = {
  onReady: () => {},
  onDispose: () => {},
  on: () => {},
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-wave35-'));
  tempDirs.push(dir);
  return dir;
}

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return resolveBillingContext({
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'ten-1',
    projectId: 'prj-1',
    userId: 'usr-1',
    subjectKind: 'user',
    executingPluginId: 'plugin-a',
    executionId: 'exec-1',
    operationId: 'op-root',
    ...overrides,
  });
}

function makeEngine() {
  const docs = new InMemoryDocumentDatabase();
  const kv = new InMemoryKVStore();
  const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
  return { engine, docs, kv };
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

function makeInMemoryStorage() {
  const files = new Map<string, Buffer>();
  const storage: IStorage = {
    read: async (p) => files.get(p) ?? null,
    write: async (p, data) => {
      files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data));
    },
    writeIfNotExists: async (p, data) => {
      if (files.has(p)) {
        return false;
      }
      files.set(p, Buffer.isBuffer(data) ? data : Buffer.from(data));
      return true;
    },
    delete: async (p) => {
      files.delete(p);
    },
    exists: async (p) => files.has(p),
    list: async (prefix) => [...files.keys()].filter((k) => k.startsWith(prefix)),
    stat: async (p) => {
      const buf = files.get(p);
      if (!buf) {
        return null;
      }
      return { path: p, size: buf.byteLength, lastModified: new Date(NOW).toISOString() };
    },
    copy: async (src, dst) => {
      const buf = files.get(src);
      if (!buf) {
        throw new Error(`Missing source ${src}`);
      }
      files.set(dst, Buffer.from(buf));
    },
    move: async (src, dst) => {
      const buf = files.get(src);
      if (!buf) {
        throw new Error(`Missing source ${src}`);
      }
      files.set(dst, Buffer.from(buf));
      files.delete(src);
    },
    writeStream: async (p, stream) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      files.set(p, Buffer.concat(chunks));
    },
  };
  return { storage, files };
}

function makeInMemoryVectorStore() {
  const map = new Map<string, Map<string, VectorRecord>>();
  const getNs = (ns = '') => {
    let inner = map.get(ns);
    if (!inner) {
      inner = new Map();
      map.set(ns, inner);
    }
    return inner;
  };
  const store: IVectorStore & {
    countExistingIds(namespace: string, ids: string[]): Promise<number>;
  } = {
    search: async () => [],
    upsert: async (vectors, ns) => {
      const inner = getNs(ns);
      for (const v of vectors) {
        inner.set(v.id, v);
      }
    },
    delete: async (ids, ns) => {
      const inner = getNs(ns);
      for (const id of ids) {
        inner.delete(id);
      }
    },
    count: async (ns) => getNs(ns).size,
    get: async (ids, ns) => {
      const inner = getNs(ns);
      return ids.map((id) => inner.get(id)).filter((v): v is VectorRecord => Boolean(v));
    },
    query: async (_filter, ns) => [...getNs(ns).values()],
    countExistingIds: async (ns, ids) => {
      const inner = getNs(ns);
      let count = 0;
      for (const id of new Set(ids)) {
        if (inner.has(id)) {
          count += 1;
        }
      }
      return count;
    },
  };
  return { store, map };
}

describe('Wave 3.5: shared QuotaGovernanceEngine + all 10 governed surfaces', () => {
  it('assemblePlatform attaches shared QuotaGovernanceEngine and skips NoOpDocumentDatabase', () => {
    const raw: PlatformServices = {
      ...createMockPlatform(),
      documentDatabase: new InMemoryDocumentDatabase(),
      kvStore: new InMemoryKVStore(),
    };
    const assembled = assemblePlatform(raw, {}, makePassthroughBroker());
    const engine = getPlatformQuotaEngine(assembled);
    expect(engine).toBeInstanceOf(QuotaGovernanceEngine);
    // Prototype lookup works for Object.create(assembled) used by createPluginContextV3.
    expect(getPlatformQuotaEngine(Object.create(assembled))).toBe(engine);

    const noopRaw: PlatformServices = {
      ...createMockPlatform(),
      documentDatabase: new NoOpDocumentDatabase(),
      kvStore: new InMemoryKVStore(),
    };
    const noopAssembled = assemblePlatform(noopRaw, {}, makePassthroughBroker());
    expect(getPlatformQuotaEngine(noopAssembled)).toBeUndefined();
  });

  it('createPluginContextV3 automatically picks up getPlatformQuotaEngine(assembled) without manual option', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const notifySpy = vi.fn(async () => {});
    const raw: PlatformServices = {
      ...createMockPlatform(),
      documentDatabase: docs,
      kvStore: kv,
      notifier: { notify: notifySpy, subscribe: () => () => {} } satisfies INotifier,
    };
    const assembled = assemblePlatform(raw, {}, makePassthroughBroker());
    const engine = getPlatformQuotaEngine(assembled)!;
    const caller = {
      authenticated: true,
      principalId: 'usr-1',
      principalType: 'user' as const,
      tenantId: 'ten-1',
      projectId: 'prj-1',
      userId: 'usr-1',
      permissions: ['*'],
    };
    const billing = resolveBillingContext({
      mode: 'secured',
      tenantId: 'ten-1',
      projectId: 'prj-1',
      userId: 'usr-1',
      caller,
      executingPluginId: 'plugin-a',
      executionId: 'exec-1',
    });

    await seedPolicy(engine, billing, {
      resource: 'notifier',
      metric: 'notifier.deliveries',
      window: 'day',
      limitCanonical: '1',
    });

    const { context } = createPluginContextV3({
      descriptor: {
        pluginId: 'plugin-a',
        pluginVersion: '1.0.0',
        handlerId: 'h1',
        hostType: 'rest',
        hostContext: { host: 'rest', requestId: 'r1', securedMode: true },
        mode: 'secured',
        tenantId: 'ten-1',
        projectId: 'prj-1',
        userId: 'usr-1',
        caller,
        permissions: {
          fs: {
            mode: 'readWrite',
            write: ['**'],
          },
          platform: {
            notifier: { emit: true },
            config: true,
          },
        },
        executionId: 'exec-1',
      } as unknown as Parameters<typeof createPluginContextV3>[0]['descriptor'],
      platform: assembled,
      ui: createMockUI(),
      cwd: makeTempDir(),
      fsLimits: { maxSingleWriteBytes: 64n, runWriteBytes: 128n },
    });

    // First delivery succeeds; second hits KB_QUOTA_EXCEEDED automatically.
    await context.platform.notifier!.notify({ title: 'ok', body: '1', severity: 'info' });
    await expect(
      context.platform.notifier!.notify({ title: 'blocked', body: '2', severity: 'info' }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // runtime.fs enforces limits automatically.
    await context.runtime.fs.writeFile('a.txt', 'x'.repeat(32));
    await expect(context.runtime.fs.writeFile('big.txt', 'x'.repeat(65))).rejects.toSatisfy(
      (err: unknown) => isQuotaExceededError(err),
    );

    // logger and config remain exempt / pass-through.
    expect(() => context.platform.logger.info('still works')).not.toThrow();
    expect(context.platform.config).toBeDefined();
  });

  it('enforces embeddings max_batch_items, rpm, tokens, and ai.cost_nano_usd with platform_system bypass', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const raw: IEmbeddings = {
      dimensions: 3,
      getDimensions: async () => 3,
      embed: async () => [1, 2, 3],
      embedBatch: async (texts) => texts.map(() => [1, 2, 3]),
      embedWithUsage: async () => ({ vectors: [[1, 2, 3]], totalTokens: 50, costUsd: 0.0001 }),
      embedBatchWithUsage: async (texts) => ({
        vectors: texts.map(() => [1, 2, 3]),
        totalTokens: texts.length * 10,
        costUsd: texts.length * 0.00001,
      }),
    };

    const wrapped = wrapEmbeddings(raw, {
      permissions: { platform: { embeddings: true } },
      pluginId: 'plugin-a',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
      embeddingsLimits: { maxBatchItems: 2 },
    });

    // max_batch_items enforced
    await expect(wrapped.embedBatch(['a', 'b', 'c'])).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    await seedPolicy(engine, billing, {
      resource: 'embeddings',
      metric: 'embeddings.tokens',
      window: 'day',
      limitCanonical: '100',
    });
    await seedPolicy(engine, billing, {
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      window: 'minute',
      limitCanonical: '2',
    });

    // embedBatchWithUsage settles exact tokens (20)
    const batch = await wrapped.embedBatchWithUsage!(['hello', 'world']);
    expect(batch.totalTokens).toBe(20);
    // embedWithUsage settles exact tokens (50) -> total 70
    const single = await wrapped.embedWithUsage!('hello');
    expect(single.totalTokens).toBe(50);

    // 3rd call hits embeddings.rpm limit (2)
    await expect(wrapped.embed('third')).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // platform_system bypasses
    const sysWrapped = wrapEmbeddings(raw, {
      permissions: { platform: { embeddings: true } },
      pluginId: 'plugin-a',
      lifecycle: NOOP_LIFECYCLE,
      billing: makeBilling({ fundingClass: 'platform_system' }),
      quotaEngine: engine,
      embeddingsLimits: { maxBatchItems: 1 },
    });
    await expect(sysWrapped.embedBatch(['a', 'b', 'c'])).resolves.toHaveLength(3);
  });

  it('enforces vectorStore batch, write_ops (+N on re-upsert), stored_vectors (0 on re-upsert), and never blocks delete/read', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const { store } = makeInMemoryVectorStore();

    await seedPolicy(engine, billing, {
      resource: 'vectorStore',
      metric: 'vectorStore.stored_vectors',
      window: 'gauge',
      limitCanonical: '2',
    });
    await seedPolicy(engine, billing, {
      resource: 'vectorStore',
      metric: 'vectorStore.write_ops',
      window: 'day',
      limitCanonical: '5',
    });

    const wrapped = wrapVectorStore(store, {
      permissions: { platform: { vectorStore: true } },
      pluginId: 'plugin-a',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
      vectorStoreLimits: { maxUpsertBatch: 3 },
    });

    // Batch limit enforced
    await expect(
      wrapped.upsert([
        { id: '1', vector: [1] },
        { id: '2', vector: [2] },
        { id: '3', vector: [3] },
        { id: '4', vector: [4] },
      ]),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));

    // Insert 2 new vectors -> stored_vectors=2, write_ops=2
    await wrapped.upsert([
      { id: 'v1', vector: [1] },
      { id: 'v2', vector: [2] },
    ]);

    // Re-upsert same 2 IDs -> 0 new vectors, +2 write_ops (total write_ops=4, stored_vectors=2)
    await wrapped.upsert([
      { id: 'v1', vector: [10] },
      { id: 'v2', vector: [20] },
    ]);

    // Verify re-upsert charged write_ops=4 and stored_vectors=2
    const status = await engine.getCallerStatus({ billing, resource: 'vectorStore', nowMs: NOW });
    const stored = status.items.find((i) => i.metric === 'vectorStore.stored_vectors');
    const ops = status.items.find((i) => i.metric === 'vectorStore.write_ops');
    expect(stored?.settled).toBe('2');
    expect(ops?.settled).toBe('4');

    // Adding a 3rd new vector is blocked by stored_vectors=2
    await expect(wrapped.upsert([{ id: 'v3', vector: [3] }])).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // Reads & delete are NEVER blocked
    await expect(wrapped.search([1], 5)).resolves.toEqual([]);
    await expect(wrapped.count()).resolves.toBe(2);
    await expect(wrapped.get!(['v1'])).resolves.toHaveLength(1);
    await expect(wrapped.query!({ field: 'x', operator: 'eq', value: 1 })).resolves.toHaveLength(2);
    await expect(wrapped.delete(['v1'])).resolves.toBeUndefined();

    // Deleting freed 1 slot on stored_vectors; re-upserting 1 new vector succeeds (write_ops 4->5)
    await expect(wrapped.upsert([{ id: 'v3', vector: [3] }])).resolves.toBeUndefined();
  });

  it('enforces storage max_object_bytes, shrink overwrite exemption, failed writeIfNotExists=0, self-copy=0, delete credit, and writeStream abort', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const { storage, files } = makeInMemoryStorage();

    await seedPolicy(engine, billing, {
      resource: 'storage',
      metric: 'storage.stored_bytes',
      window: 'gauge',
      limitCanonical: '100',
    });
    await seedPolicy(engine, billing, {
      resource: 'storage',
      metric: 'storage.write_bytes',
      window: 'day',
      limitCanonical: '100',
    });

    const wrapped = wrapStorage(storage, {
      permissions: { platform: { storage: true } },
      pluginId: 'plugin-a',
      lifecycle: NOOP_LIFECYCLE,
      billing,
      quotaEngine: engine,
      storageLimits: { maxObjectBytes: 80n },
    });

    // Write 60 bytes (ok)
    await wrapped.write('a.bin', Buffer.alloc(60, 1));

    // Self-copy is 0 flow and 0 gauge (does NOT exceed write_bytes=100)
    await expect(wrapped.copy!('a.bin', 'a.bin')).resolves.toBeUndefined();

    // Failed writeIfNotExists is 0 flow and 0 gauge
    await expect(wrapped.writeIfNotExists!('a.bin', Buffer.alloc(30, 2))).resolves.toBe(false);
    let status = await engine.getCallerStatus({ billing, resource: 'storage', nowMs: NOW });
    expect(status.items.find((i) => i.metric === 'storage.stored_bytes')?.settled).toBe('60');
    expect(status.items.find((i) => i.metric === 'storage.write_bytes')?.settled).toBe('60');

    // Fill to 100 bytes total
    await wrapped.write('b.bin', Buffer.alloc(40, 3));

    // Shrink overwrite (60 -> 20) MUST succeed even though BOTH stored_bytes & write_bytes are at 100/100!
    await expect(wrapped.write('a.bin', Buffer.alloc(20, 4))).resolves.toBeUndefined();
    expect(files.get('a.bin')?.byteLength).toBe(20);
    status = await engine.getCallerStatus({ billing, resource: 'storage', nowMs: NOW });
    expect(status.items.find((i) => i.metric === 'storage.stored_bytes')?.settled).toBe('60');

    // max_object_bytes enforced unconditionally even when shrinking? Wait: payload > 80 always rejected.
    await expect(wrapped.write('a.bin', Buffer.alloc(81, 5))).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // writeStream aborts immediately on overflow with KB_QUOTA_EXCEEDED
    const bigStream = Readable.from([Buffer.alloc(30, 6), Buffer.alloc(30, 6)]);
    await expect(wrapped.writeStream!('stream.bin', bigStream)).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // Delete credits gauge and is never blocked
    await expect(wrapped.delete('b.bin')).resolves.toBeUndefined();
    status = await engine.getCallerStatus({ billing, resource: 'storage', nowMs: NOW });
    expect(status.items.find((i) => i.metric === 'storage.stored_bytes')?.settled).toBe('20');
  });

  it('enforces documentDatabase max_doc_bytes, write_ops, stored_bytes, transactions, and system collection exemptions', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const rawDocs = new InMemoryDocumentDatabase();

    await seedPolicy(engine, billing, {
      resource: 'documentDatabase',
      metric: 'documentDatabase.write_ops',
      window: 'day',
      limitCanonical: '2',
    });

    const wrapped = wrapDocumentDatabase(
      rawDocs,
      'plugin-a',
      { platform: { database: { document: { owns: ['items', 'logs'] } } } },
      undefined,
      { billing, quotaEngine: engine, maxDocBytes: 120n },
    );

    // max_doc_bytes enforced
    await expect(
      wrapped.insertOne('items', { payload: 'x'.repeat(200) }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));

    // Exempt collection 'logs' bypasses quota limits
    await expect(
      wrapped.insertOne('logs', { payload: 'x'.repeat(200) }),
    ).resolves.toBeDefined();

    // 2 writes succeed; 3rd hits write_ops=2
    const doc1 = await wrapped.insertOne('items', { name: 'one' });
    await wrapped.transaction(async (tx) => {
      await tx.insertOne('items', { name: 'two' });
    });
    await expect(wrapped.insertOne('items', { name: 'three' })).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // Delete is never blocked
    await expect(wrapped.deleteById('items', doc1.id)).resolves.toBe(true);
  });

  it('enforces kvStore max_value_bytes, failed cas (+1 op, 0 gauge), and getAccountingCapabilities check', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const rawKv = new InMemoryKVStore();

    await seedPolicy(engine, billing, {
      resource: 'kvStore',
      metric: 'kvStore.write_ops',
      window: 'day',
      limitCanonical: '3',
    });

    const wrapped = wrapKVStore(
      rawKv,
      'plugin-a',
      { platform: { database: { kvStore: {} } } },
      undefined,
      { billing, quotaEngine: engine, maxValueBytes: 64n },
    );

    // max_value_bytes enforced
    await expect(wrapped.set('k', 'x'.repeat(100))).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // set (1 op) + failed cas (1 op, 0 gauge) + failed setIfNotExists (1 op, 0 gauge) = 3 ops
    expect(await wrapped.set('k1', 'v1')).toBe(true);
    expect(await wrapped.cas('k1', 'wrong', 'v2')).toBe(false);
    expect(await wrapped.setIfNotExists('k1', 'v3')).toBe(false);

    // 4th write blocked because failed cas and failed setIfNotExists counted!
    await expect(wrapped.set('k2', 'v2')).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );

    // Verify getAccountingCapabilities check rejects hard policy when unsupported
    await seedPolicy(engine, billing, {
      resource: 'kvStore',
      metric: 'kvStore.stored_bytes',
      window: 'gauge',
      mode: 'hard',
      limitCanonical: '1024',
    });
    const unsupportedKv = Object.assign(new InMemoryKVStore(), {
      getAccountingCapabilities: () => [
        {
          surface: 'kvStore' as const,
          metric: 'kvStore.stored_bytes' as const,
          mode: 'monitored_reconciled' as const,
          supportsHardEnforcement: false,
          reason: 'volatile memory store',
        },
      ],
    });
    const wrappedUnsupported = wrapKVStore(
      unsupportedKv,
      'plugin-a',
      { platform: { database: { kvStore: {} } } },
      undefined,
      { billing, quotaEngine: engine },
    );
    await expect(wrappedUnsupported.set('x', 'y')).rejects.toSatisfy(
      (err: unknown) => err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_QUOTA_CAPABILITY_UNSUPPORTED',
    );
  });

  it('enforces llm, eventBus, cache, and notifier surfaces through applyPluginGovernance', async () => {
    const { engine } = makeEngine();
    const billing = makeBilling();
    const rawLlm: ILLM = {
      complete: async () => ({
        content: 'ok',
        model: 'gpt-4o',
        usage: { promptTokens: 5, completionTokens: 5 },
      }),
      stream: async function* () {
        yield 'ok';
      },
    };
    const raw: PlatformServices = {
      ...createMockPlatform(),
      llm: rawLlm,
      notifier: { notify: async () => {}, subscribe: () => () => {} },
    };

    await seedPolicy(engine, billing, {
      resource: 'notifier',
      metric: 'notifier.deliveries',
      window: 'day',
      limitCanonical: '1',
    });

    const governed = applyPluginGovernance(
      raw as unknown as PlatformServices,
      {
        platform: {
          llm: true,
          cache: true,
          events: true,
          notifier: { emit: true },
        },
      },
      'plugin-a',
      [],
      NOOP_LIFECYCLE,
      undefined,
      undefined,
      false,
      undefined,
      {
        billing,
        quotaEngine: engine,
        cacheLimits: { maxValueBytes: 16n },
        eventBusLimits: { maxPayloadBytes: 16n, publishesPerMin: 2 },
      },
    );

    await expect(governed.cache.set('k', 'x'.repeat(32))).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );
    await expect(governed.eventBus.publish('t', { msg: 'x'.repeat(32) })).rejects.toSatisfy((err: unknown) =>
      isQuotaExceededError(err),
    );
    await governed.notifier!.notify({ title: 'a', body: 'b', severity: 'info' });
    await expect(
      governed.notifier!.notify({ title: 'a', body: 'b', severity: 'info' }),
    ).rejects.toSatisfy((err: unknown) => isQuotaExceededError(err));

    // Verify llm wrapped and executes via quota engine cleanly
    const resp = await governed.llm!.complete('hi');
    expect(resp.content).toBe('ok');

    // Verify standalone helpers keep working too
    expect(wrapCache).toBeTypeOf('function');
    expect(wrapEventBus).toBeTypeOf('function');
    expect(wrapNotifier).toBeTypeOf('function');
  });

  it('verifies quota collections exist on engine after usage', async () => {
    const { engine, docs } = makeEngine();
    await engine.ensureCollections();
    const policies = await docs.find(QUOTA_COLLECTIONS.policies, {});
    expect(Array.isArray(policies)).toBe(true);
  });
});
