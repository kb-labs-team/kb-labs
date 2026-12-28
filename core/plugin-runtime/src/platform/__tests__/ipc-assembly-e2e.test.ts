import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type {
  IAnalytics,
  ICache,
  IEmbeddings,
  ILLM,
  IPlatformAdapters,
  IStorage,
} from '@kb-labs/core-platform';
import type { StorageMetadata } from '@kb-labs/core-platform/adapters';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import {
  CacheProxy,
  EmbeddingsProxy,
  LLMProxy,
  StdioPlatformServer,
  StdioTransport,
  StorageProxy,
  createStdioChannel,
} from '@kb-labs/core-ipc';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import { makeAssemblyHook } from '../assembly-hook.js';
import { createHostGovernedIpcPlatform } from '../host-ipc-governance.js';

function createMemoryStorage(): { storage: IStorage; data: Map<string, Buffer> } {
  const data = new Map<string, Buffer>();
  const storage: IStorage = {
    async read(filePath) {
      return data.get(filePath) ?? null;
    },
    async write(filePath, content) {
      data.set(filePath, Buffer.isBuffer(content) ? content : Buffer.from(content));
    },
    async writeIfNotExists(filePath, content) {
      if (data.has(filePath)) {
        return false;
      }
      data.set(filePath, Buffer.isBuffer(content) ? content : Buffer.from(content));
      return true;
    },
    async delete(filePath) {
      data.delete(filePath);
    },
    async exists(filePath) {
      return data.has(filePath);
    },
    async list(prefix) {
      return [...data.keys()].filter((k) => k.startsWith(prefix));
    },
    async listWithMetadata(prefix): Promise<StorageMetadata[]> {
      return [...data.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, buf]) => ({
          path: k,
          size: buf.length,
          lastModified: '2026-12-28T00:00:00.000Z',
        }));
    },
  };
  return { storage, data };
}

describe('full assembly -> governed IPC -> stdio server -> client proxies', () => {
  it('round-trips embedWithUsage, binary writeIfNotExists, listWithMetadata, cache CAS, and llm capabilities', async () => {
    const events: Array<{ type: string; properties?: Record<string, unknown> }> = [];
    const analytics: IAnalytics = {
      track: vi.fn(async (type, properties) => {
        events.push({ type, properties });
      }),
      identify: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
    };

    const rawEmbeddings: IEmbeddings = {
      dimensions: 3,
      async getDimensions() {
        return 3;
      },
      async embed() {
        throw new Error('embedWithUsage should be used');
      },
      async embedBatch() {
        throw new Error('embedBatchWithUsage should be used');
      },
      async embedWithUsage() {
        return { vectors: [[0.25, 0.5, 0.75]], model: 'text-embedding-3-small', totalTokens: 7 };
      },
      async embedBatchWithUsage(texts) {
        return {
          vectors: texts.map((_, i) => [i + 0.25, 0.5, 0.75]),
          model: 'text-embedding-3-small',
          totalTokens: texts.length * 5,
        };
      },
    };

    const rawLlm: ILLM = {
      async complete() {
        return { content: 'ok', usage: { promptTokens: 1, completionTokens: 1 }, model: 'gpt-test' };
      },
      async *stream() {
        yield 'ok';
      },
      getProtocolCapabilities() {
        return {
          cache: { supported: true, protocol: 'auto_prefix', scopes: ['prefix'] },
          stream: { supported: true },
        };
      },
    };

    const rawCache = new InMemoryCache() as ICache;
    const { storage: rawStorage, data: rawStorageData } = createMemoryStorage();

    const rawPlatform = {
      analytics,
      embeddings: rawEmbeddings,
      llm: rawLlm,
      cache: rawCache,
      storage: rawStorage,
    } as unknown as IPlatformAdapters;

    const broker = new ResourceBroker(new InMemoryRateLimitBackend());
    broker.register('embeddings', {
      rateLimits: { requestsPerMinute: 600, tokensPerMinute: 100_000 },
      executor: async (op, args) => {
        if (op === 'embedWithUsage') {
          return rawEmbeddings.embedWithUsage!(args[0] as string);
        }
        if (op === 'embedBatchWithUsage') {
          return rawEmbeddings.embedBatchWithUsage!(args[0] as string[]);
        }
        throw new Error(`unexpected embeddings op: ${op}`);
      },
    });
    const assemblyHook = makeAssemblyHook();
    const assembledPartial = assemblyHook(rawPlatform, broker, {});
    const assembledPlatform = {
      ...rawPlatform,
      ...assembledPartial,
    } as IPlatformAdapters;

    const descriptor = {
      hostType: 'rest' as const,
      pluginId: 'chain-plugin',
      pluginVersion: '1.0.0',
      requestId: 'req-e2e',
      mode: 'secured' as const,
      tenantId: 'tenant-1',
      projectId: 'project-1',
      userId: 'user-1',
      permissions: {
        platform: {
          llm: true,
          embeddings: true,
          cache: true,
          storage: { paths: ['docs'] },
        },
      },
      hostContext: {
        host: 'rest' as const,
        method: 'POST',
        path: '/e2e',
        requestId: 'req-e2e',
        traceId: 'trace-e2e',
        securedMode: true,
      },
    };

    const { governed, allowedAdapters } = createHostGovernedIpcPlatform(assembledPlatform, descriptor);

    // Wire in-memory framed stdio streams (no temp-dir chmod required).
    const hostToChild = new PassThrough();
    const childToHost = new PassThrough();
    const hostChannel = createStdioChannel(childToHost, hostToChild);
    const childChannel = createStdioChannel(hostToChild, childToHost);

    const server = new StdioPlatformServer(hostChannel, governed, { allowedAdapters });
    const transport = new StdioTransport(childChannel);

    const embeddingsProxy = new EmbeddingsProxy(transport);
    const storageProxy = new StorageProxy(transport);
    const cacheProxy = new CacheProxy(transport);
    const llmProxy = new LLMProxy(transport);

    try {
      // 1. Embeddings usage round-trip through makeAssemblyHook -> AnalyticsEmbeddings -> governance -> IPC
      const single = await embeddingsProxy.embedWithUsage('hello');
      expect(single).toEqual({
        vectors: [[0.25, 0.5, 0.75]],
        model: 'text-embedding-3-small',
        totalTokens: 7,
      });

      const batch = await embeddingsProxy.embedBatchWithUsage(['a', 'b']);
      expect(batch).toEqual({
        vectors: [[0.25, 0.5, 0.75], [1.25, 0.5, 0.75]],
        model: 'text-embedding-3-small',
        totalTokens: 10,
      });

      // Analytics tracked exactly once per operation (no double counting).
      expect(events.filter((e) => e.type === 'embeddings.embed.completed')).toHaveLength(1);
      expect(events.filter((e) => e.type === 'embeddings.embedBatch.completed')).toHaveLength(1);

      // 2. Storage binary writeIfNotExists + read + listWithMetadata scope restoration
      const binary = Buffer.from([0, 1, 2, 127, 255]);
      expect(await storageProxy.writeIfNotExists?.('docs/doc.bin', binary)).toBe(true);
      expect(await storageProxy.writeIfNotExists?.('docs/doc.bin', Buffer.from([9]))).toBe(false);
      expect(await storageProxy.read('docs/doc.bin')).toEqual(binary);

      const physicalKeys = [...rawStorageData.keys()];
      expect(physicalKeys).toHaveLength(1);
      expect(physicalKeys[0]).not.toBe('docs/doc.bin');
      expect(physicalKeys[0]).toContain('tenant-1');
      expect(physicalKeys[0]?.endsWith('docs/doc.bin')).toBe(true);

      const listed = await storageProxy.listWithMetadata?.('docs');
      expect(listed?.map((item) => item.path)).toEqual(['docs/doc.bin']);

      // 3. Cache CAS methods round-trip with physical scope prefix
      await cacheProxy.set('lease:1', 'owner-a', 5_000);
      expect(await cacheProxy.refreshIfEquals('lease:1', 'owner-a', 10_000)).toBe(true);
      expect(await cacheProxy.replaceIfEquals('lease:1', 'owner-a', 'owner-b', 10_000)).toBe(true);
      expect(await cacheProxy.deleteIfEquals('lease:1', 'owner-a')).toBe(false);
      expect(await cacheProxy.deleteIfEquals('lease:1', 'owner-b')).toBe(true);

      // 4. LLM protocol capabilities
      expect(await llmProxy.getProtocolCapabilities()).toEqual({
        cache: { supported: true, protocol: 'auto_prefix', scopes: ['prefix'] },
        stream: { supported: true },
      });
    } finally {
      transport.close();
      server.close();
      hostChannel.close();
      childChannel.close();
      await broker.shutdown();
    }
  });
});
