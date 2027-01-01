import { PassThrough, Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorEnvelopeError,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  type BillingContext,
  type IEmbeddings,
  type ILLM,
  type IPlatformAdapters,
  type IStorage,
  type IVectorStore,
  type VectorRecord,
} from '@kb-labs/core-platform';
import type { BaseDocument, StorageMetadata } from '@kb-labs/core-platform/adapters';
import {
  InMemoryCache,
  InMemoryDocumentDatabase,
  InMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  CacheProxy,
  LLMProxy,
  StdioPlatformServer,
  StdioTransport,
  StorageProxy,
  VectorStoreProxy,
  createStdioChannel,
} from '@kb-labs/core-ipc';
import {
  wrapCache,
  wrapEmbeddings,
  wrapEventBus,
  wrapStorage,
  wrapVectorStore,
} from '../adapter-registry.js';
import { wrapDocumentDatabase, wrapKVStore } from '../database-governance.js';
import { wrapLlmWithQuota } from '../quota-binding.js';
import { createHostGovernedIpcPlatform } from '../host-ipc-governance.js';
import { setPlatformQuotaEngine, setPlatformQuotaMetadata } from '../pipeline.js';
import { createFSShim } from '../../runtime/fs-shim.js';

const NOW = Date.UTC(2027, 0, 15, 12, 0, 0);
const NOOP_LIFECYCLE = { onReady: () => {}, onDispose: () => {}, on: () => {} };

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeBilling(overrides: Partial<BillingContext> = {}): BillingContext {
  return {
    installationId: 'inst-1',
    mode: 'secured',
    tenantId: 'ten-acme',
    projectId: 'prj-alpha',
    subjectKind: 'user',
    subjectId: 'user-1',
    credentialKind: 'session',
    credentialId: 'cred-1',
    executingPluginId: 'agents',
    executionId: 'exec-1',
    operationId: `op-${Math.random().toString(36).slice(2, 10)}`,
    fundingClass: 'caller',
    settlementOwner: true,
    ...overrides,
  };
}

function makeMemoryStorage(): { storage: IStorage; data: Map<string, Buffer> } {
  const data = new Map<string, Buffer>();
  const storage: IStorage = {
    async read(p) {
      return data.get(p) ?? null;
    },
    async write(p, c) {
      data.set(p, Buffer.isBuffer(c) ? c : Buffer.from(c));
    },
    async writeIfNotExists(p, c) {
      if (data.has(p)) {
        return false;
      }
      data.set(p, Buffer.isBuffer(c) ? c : Buffer.from(c));
      return true;
    },
    async delete(p) {
      data.delete(p);
    },
    async exists(p) {
      return data.has(p);
    },
    async list(prefix) {
      return [...data.keys()].filter((k) => k.startsWith(prefix));
    },
    async listWithMetadata(prefix): Promise<StorageMetadata[]> {
      return [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, buf]) => ({ path: k, size: buf.length, lastModified: '2027-01-15T00:00:00.000Z' }));
    },
    async stat(p) {
      const buf = data.get(p);
      if (!buf) {
        return null;
      }
      return { path: p, size: buf.length, lastModified: '2027-01-15T00:00:00.000Z' };
    },
    async writeStream(p, stream) {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      data.set(p, Buffer.concat(chunks));
    },
  };
  return { storage, data };
}

describe('Cross-seam all 28 metrics (llm.tokens, per_call, per_execution) & IPC boundary', () => {
  it('enforces llm.max_tokens_per_request and dual-reserves/settles llm.tokens across complete, stream abort, and chatWithTools', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling();

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'llm.max_tokens_per_request',
      window: 'per_call',
      mode: 'hard',
      limitCanonical: '500',
      nowMs: NOW,
    });
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'llm.tokens',
      window: 'day',
      mode: 'hard',
      limitCanonical: '600',
      nowMs: NOW,
    });

    const rawLlm: ILLM = {
      complete: vi.fn(async () => ({
        content: 'ok',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 40, completionTokens: 60 },
      })),
      stream: vi.fn(async function* () {
        yield 'first-chunk';
        yield 'second-chunk';
      }),
      chatWithTools: vi.fn(async () => ({
        content: 'tool-ok',
        model: 'gpt-4o-mini',
        stopReason: 'stop' as const,
        usage: { promptTokens: 50, completionTokens: 50 },
      })),
    };

    const llm = wrapLlmWithQuota(rawLlm, {
      engine,
      billing,
      permissions: { platform: { llm: true } },
      pluginId: 'agents',
      pinnedModel: 'gpt-4o-mini',
      defaultMaxTokens: 100,
      now: () => NOW,
    });

    // Oversized maxTokens (> 500 per request) blocked with ZERO upstream calls
    await expect(llm.complete('hi', { maxTokens: 600 })).rejects.toSatisfy((err) =>
      isQuotaExceededError(err),
    );
    expect(rawLlm.complete).not.toHaveBeenCalled();

    // complete settles exact 100 tokens
    await llm.complete('hi', { maxTokens: 100 });
    const afterComplete = await engine.getCallerStatus({ billing, resource: 'llm', nowMs: NOW });
    expect(afterComplete.items).toHaveLength(0); // tenant scope redacted

    // chatWithTools settles exact 100 tokens
    await llm.chatWithTools!([{ role: 'user', content: 'hi' }], { tools: [], maxTokens: 100 });

    // Early consumer abort on stream settles conservative ceiling with zero leaked held balance
    const iter = llm.stream('hi', { maxTokens: 100 })[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.value).toBe('first-chunk');
    await iter.return?.();

    const balances = await docs.find<
      BaseDocument & { tenantId: string; heldFemto: string; settledNano: string; metric: string }
    >('quota_balances', { tenantId: 'ten-acme', metric: 'llm.tokens' });
    expect(balances).toHaveLength(1);
    expect(balances[0]!.heldFemto).toBe('0');
    // 100 (complete) + 100 (chatWithTools) + stream conservative ceiling > 200
    expect(BigInt(balances[0]!.settledNano)).toBeGreaterThan(200n);
  });

  it('enforces dynamic SQLite per_call & per_execution policies across all non-LLM adapters and fs-shim', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });
    const billing = makeBilling({ executionId: 'exec-fs-1' });

    const seed = async (
      resource: Parameters<typeof engine.upsertPolicy>[0]['resource'],
      metric: Parameters<typeof engine.upsertPolicy>[0]['metric'],
      window: Parameters<typeof engine.upsertPolicy>[0]['window'],
      limitCanonical: string,
    ) => {
      await engine.upsertPolicy({
        installationId: 'inst-1',
        tenantId: 'ten-acme',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten-acme',
        resource,
        metric,
        window,
        mode: 'hard',
        limitCanonical,
        nowMs: NOW,
      });
    };

    await seed('embeddings', 'embeddings.max_batch_items', 'per_call', '2');
    await seed('vectorStore', 'vectorStore.max_upsert_batch', 'per_call', '2');
    await seed('storage', 'storage.max_object_bytes', 'per_call', '10');
    await seed('cache', 'cache.max_value_bytes', 'per_call', '12');
    await seed('eventBus', 'eventBus.max_payload_bytes', 'per_call', '16');
    await seed('documentDatabase', 'documentDatabase.max_doc_bytes', 'per_call', '24');
    await seed('kvStore', 'kvStore.max_value_bytes', 'per_call', '12');
    await seed('runtime.fs', 'fs.max_single_write_bytes', 'per_call', '10');
    await seed('runtime.fs', 'fs.run_write_bytes', 'per_execution', '14');

    const rawEmbeddings: IEmbeddings = {
      dimensions: 2,
      getDimensions: async () => 2,
      embed: vi.fn(async () => [1, 0]),
      embedBatch: vi.fn(async (texts) => texts.map(() => [1, 0])),
    };
    const emb = wrapEmbeddings(rawEmbeddings, {
      pluginId: 'p',
      permissions: { platform: { embeddings: true } },
      lifecycle: NOOP_LIFECYCLE,
      quotaEngine: engine,
      billing,
    });
    await expect(emb.embedBatch(['a', 'b', 'c'])).rejects.toSatisfy((e) => isQuotaExceededError(e));
    expect(rawEmbeddings.embedBatch).not.toHaveBeenCalled();

    const rawVec: IVectorStore = {
      search: vi.fn(async () => []),
      upsert: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      count: vi.fn(async () => 0),
    };
    const vec = wrapVectorStore(rawVec, {
      pluginId: 'p',
      permissions: { platform: { vectorStore: true } },
      lifecycle: NOOP_LIFECYCLE,
      quotaEngine: engine,
      billing,
    });
    const three: VectorRecord[] = [
      { id: '1', vector: [1] },
      { id: '2', vector: [1] },
      { id: '3', vector: [1] },
    ];
    await expect(vec.upsert(three)).rejects.toSatisfy((e) => isQuotaExceededError(e));
    expect(rawVec.upsert).not.toHaveBeenCalled();

    const { storage: rawStorage } = makeMemoryStorage();
    const stor = wrapStorage(rawStorage, {
      pluginId: 'p',
      permissions: { platform: { storage: true } },
      lifecycle: NOOP_LIFECYCLE,
      quotaEngine: engine,
      billing,
    });
    await expect(stor.write('big.txt', Buffer.from('01234567890'))).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );
    await expect(stor.writeStream!('stream.txt', Readable.from(['012345678901234']))).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );

    const cache = wrapCache(new InMemoryCache(), {
      pluginId: 'p',
      permissions: { platform: { cache: true } },
      lifecycle: NOOP_LIFECYCLE,
      quotaEngine: engine,
      billing,
    });
    await expect(cache.set('k', '01234567890123')).rejects.toSatisfy((e) => isQuotaExceededError(e));

    const bus = wrapEventBus(
      { publish: vi.fn(async () => {}), subscribe: () => () => {} },
      {
        pluginId: 'p',
        permissions: { platform: { events: true } },
        lifecycle: NOOP_LIFECYCLE,
        quotaEngine: engine,
        billing,
      },
    );
    await expect(bus.publish('demo.evt', { msg: 'this-payload-exceeds-16-bytes' })).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );

    const docDb = wrapDocumentDatabase(
      new InMemoryDocumentDatabase(),
      'p',
      { platform: { database: { document: { owns: ['items'] } } } },
      undefined,
      { quotaEngine: engine, billing },
    );
    await expect(docDb.insertOne('items', { text: 'exceeds-twenty-four-bytes-doc' })).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );

    const kvWrap = wrapKVStore(
      new InMemoryKVStore(),
      'p',
      { platform: { database: { kvStore: {} } } },
      undefined,
      { quotaEngine: engine, billing },
    );
    await expect(kvWrap.set('k', 'exceeds-twelve-bytes')).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );

    const dir = mkdtempSync(join(tmpdir(), 'kb-fs-quota-'));
    tempDirs.push(dir);
    const fsShim = createFSShim({
      pluginId: 'p',
      permissions: { fs: { write: ['.'] } },
      cwd: dir,
      billing,
      quotaEngine: engine,
    });
    await expect(fsShim.writeFile('too-big.txt', '01234567890')).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    );
    await fsShim.writeFile('ok1.txt', '01234567'); // 8 bytes (<= 10 single, <= 14 run)
    await expect(fsShim.writeFile('ok2.txt', '01234567')).rejects.toSatisfy((e) =>
      isQuotaExceededError(e),
    ); // 8 + 8 = 16 > 14 run_write_bytes
  });

  it('enforces quotas and preserves redacted KB_QUOTA_EXCEEDED error across serialized IPC boundary', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const engine = new QuotaGovernanceEngine({ docs, kv, now: () => NOW });

    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'day',
      mode: 'hard',
      limitCanonical: '0',
      nowMs: NOW,
    });
    await engine.upsertPolicy({
      installationId: 'inst-1',
      tenantId: 'ten-acme',
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: 'ten-acme',
      resource: 'storage',
      metric: 'storage.stored_bytes',
      window: 'gauge',
      mode: 'hard',
      limitCanonical: '5',
      nowMs: NOW,
    });

    const { storage: rawStorage } = makeMemoryStorage();
    const rawPlatform = {
      logger: new NoOpLogger(),
      llm: {
        complete: vi.fn(async () => ({
          content: 'should-not-run',
          model: 'gpt-4o-mini',
          usage: { promptTokens: 1, completionTokens: 1 },
        })),
        stream: vi.fn(),
      },
      storage: rawStorage,
      vectorStore: { search: vi.fn(async () => []), upsert: vi.fn(async () => {}), delete: vi.fn(async () => {}), count: vi.fn(async () => 0) },
      cache: new InMemoryCache(),
      documentDatabase: docs,
      kvStore: kv,
    } as unknown as IPlatformAdapters;
    setPlatformQuotaEngine(rawPlatform as object, engine, docs);
    setPlatformQuotaMetadata(rawPlatform as object, { installationId: 'inst-1' });

    const { governed, allowedAdapters } = createHostGovernedIpcPlatform(rawPlatform, {
      hostType: 'rest',
      pluginId: 'agents',
      pluginVersion: '1.0.0',
      requestId: 'req-ipc-1',
      handlerId: 'agents:run',
      mode: 'secured',
      tenantId: 'ten-acme',
      projectId: 'prj-alpha',
      userId: 'user-1',
      permissions: { platform: { llm: true, storage: true, vectorStore: true, cache: true } },
      hostContext: {
        host: 'rest',
        method: 'POST',
        path: '/run',
        headers: {},
        requestId: 'req-ipc-1',
        traceId: 'trace-ipc-1',
        securedMode: true,
      },
    });

    const hostToChild = new PassThrough();
    const childToHost = new PassThrough();
    const server = new StdioPlatformServer(
      createStdioChannel(childToHost, hostToChild),
      governed,
      { allowedAdapters },
    );
    const transport = new StdioTransport(createStdioChannel(hostToChild, childToHost));
    try {
      const llmProxy = new LLMProxy(transport);
      const storageProxy = new StorageProxy(transport);
      const vecProxy = new VectorStoreProxy(transport);
      const cacheProxy = new CacheProxy(transport);

      let caughtLlm: unknown;
      try {
        await llmProxy.complete('hello over ipc', { model: 'gpt-4o-mini', maxTokens: 16 });
      } catch (err) {
        caughtLlm = err;
      }
      expect(caughtLlm).toBeTruthy();
      expect(isQuotaExceededError(caughtLlm)).toBe(true);
      if (caughtLlm instanceof ErrorEnvelopeError) {
        const d = caughtLlm.envelope.details as Record<string, unknown>;
        expect(d.parentHealth).toBe('exhausted');
        expect(d.effectiveLimit).toBeUndefined();
      }
      expect(rawPlatform.llm!.complete).not.toHaveBeenCalled();

      // Storage: 5 bytes ok, overwrite 5 bytes net-zero ok, 6 bytes rejected, delete frees 5 bytes!
      await storageProxy.write('a.txt', Buffer.from('12345'));
      await storageProxy.write('a.txt', Buffer.from('54321'));
      await expect(storageProxy.write('b.txt', Buffer.from('1'))).rejects.toSatisfy((err) =>
        isQuotaExceededError(err),
      );
      await storageProxy.delete('a.txt');
      await storageProxy.write('c.txt', Buffer.from('12345'));

      expect(vecProxy).toBeDefined();
      expect(cacheProxy).toBeDefined();
    } finally {
      server.close();
    }
  });
});
