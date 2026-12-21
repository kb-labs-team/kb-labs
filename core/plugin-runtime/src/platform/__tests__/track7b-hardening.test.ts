import { describe, expect, it, vi } from 'vitest';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type {
  CacheAdapter,
  LLMAdapter,
  PlatformServices,
  StorageAdapter,
  VectorStoreAdapter,
} from '@kb-labs/plugin-contracts';
import type { INotifier } from '@kb-labs/core-platform';
import { createInMemoryDocumentDatabase, InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { normalizeExecutionScope } from '../execution-scope.js';
import {
  wrapCache,
  wrapLlm,
  wrapNotifier,
  wrapStorage,
  wrapVectorStore,
} from '../adapter-registry.js';
import { createGovernedPlatformServices } from '../governed.js';
import { wrapDocumentDatabase } from '../database-governance.js';
import { computeAllowedIpcAdapters, createHostGovernedIpcPlatform } from '../host-ipc-governance.js';
import { createStateAPI } from '../../api/state.js';
import { createPluginContextV3 } from '../../context/context-factory.js';
import { createMockPlatform, createMockUI } from '../../__tests__/test-mocks.js';
import type { MiddlewareContext } from '../middleware.js';

function makeCtx(
  platform: Record<string, unknown>,
  scope?: ReturnType<typeof normalizeExecutionScope>,
  pluginId = scope?.principalId ?? 'plugin-a',
): MiddlewareContext {
  return {
    pluginId,
    permissions: { platform: platform as never },
    lifecycle: { onReady: vi.fn(), onDispose: vi.fn(), on: vi.fn() },
    ...(scope ? { scope } : {}),
  };
}

describe('Track 7B governance precision and IPC hardening', () => {
  const scopeA = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    userId: 'alice',
    actorType: 'plugin',
    principalId: 'plugin-a',
  });
  const scopeB = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 'tenant-b',
    projectId: 'proj-b',
    userId: 'bob',
    actorType: 'plugin',
    principalId: 'plugin-a',
  });

  // case: S-382.2
  it('throws on empty LLM model allowlist and pins omitted model to allowedModels[0]', async () => {
    const adapter: LLMAdapter = {
      complete: vi.fn(async () => ({ content: 'ok', usage: { promptTokens: 1, completionTokens: 1 }, model: 'm' })),
      stream: vi.fn(async function* () { yield 'c'; }),
      chatWithTools: vi.fn(async () => ({ content: 'tool', usage: { promptTokens: 1, completionTokens: 1 }, model: 'm' })),
    };

    expect(() => wrapLlm(adapter, makeCtx({ llm: { models: [] } }, scopeA))).toThrow(PermissionError);

    const wrapped = wrapLlm(adapter, makeCtx({ llm: { models: ['gpt-4o-mini', 'gpt-4o'] } }, scopeA));
    await wrapped.complete('hi');
    expect(adapter.complete).toHaveBeenCalledWith('hi', { model: 'gpt-4o-mini' });

    for await (const _chunk of wrapped.stream('hi')) { void _chunk; }
    expect(adapter.stream).toHaveBeenCalledWith('hi', { model: 'gpt-4o-mini' });

    await wrapped.chatWithTools!([{ role: 'user', content: 'hi' }], { tools: [] });
    expect(adapter.chatWithTools).toHaveBeenCalledWith([{ role: 'user', content: 'hi' }], { tools: [], model: 'gpt-4o-mini' });
  });

  // case: S-382.3
  it('enforces multi-collection VectorStore allowlists with injective col:/pl: namespaces', async () => {
    const raw: VectorStoreAdapter = {
      search: vi.fn(async () => []),
      upsert: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      count: vi.fn(async () => 0),
      get: vi.fn(async () => []),
      query: vi.fn(async () => []),
    };

    const wrapped = wrapVectorStore(
      raw,
      makeCtx({ vectorStore: { collections: ['docs', 'docs2', 'pl:victim:'] } }, scopeA),
    );

    await expect(wrapped.search([0.1], 5, undefined, 'forbidden')).rejects.toThrow(PermissionError);

    await wrapped.upsert([{ id: '1', vector: [0.1] }], 'docs');
    await wrapped.upsert([{ id: '1', vector: [0.1] }], 'docs2');
    await wrapped.upsert([{ id: '1', vector: [0.1] }], 'pl:victim:');

    const callNs = (raw.upsert as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as string);
    expect(callNs[0]).toBe('v1/t:tenant-a/p:proj-a/col:docs/');
    expect(callNs[1]).toBe('v1/t:tenant-a/p:proj-a/col:docs2/');
    expect(callNs[2]).toBe('v1/t:tenant-a/p:proj-a/col:pl%3Avictim%3A/');
    expect(new Set(callNs).size).toBe(3);

    await wrapped.count('docs2');
    expect(raw.count).toHaveBeenCalledWith('v1/t:tenant-a/p:proj-a/col:docs2/');
  });

  // case: S-382.2
  it('enforces storage segment boundaries, rejects dot segments and empty file keys', async () => {
    const raw: StorageAdapter = {
      read: vi.fn(async () => null),
      write: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      exists: vi.fn(async () => false),
      list: vi.fn(async () => []),
    };

    const wrapped = wrapStorage(raw, makeCtx({ storage: { paths: ['/allowed'] } }, scopeA));
    await expect(wrapped.read('/allowed/./file.txt')).rejects.toThrow(PermissionError);
    await expect(wrapped.read('')).rejects.toThrow(PermissionError);
    await expect(wrapped.write('/', Buffer.from('x'))).rejects.toThrow(PermissionError);
    await expect(wrapped.delete('/')).rejects.toThrow(PermissionError);
    await expect(wrapped.exists('')).rejects.toThrow(PermissionError);
    await expect(wrapped.read('/allowed-other/file.txt')).rejects.toThrow(PermissionError);

    await wrapped.write('/allowed/file.txt', Buffer.from('ok'));
    expect(raw.write).toHaveBeenCalledTimes(1);
    await expect(wrapped.list('/allowed')).resolves.toEqual([]);
  });

  // case: S-382.2
  it('validates cache.clear patterns and matches wildcards linearly without ReDoS', async () => {
    const clearSpy = vi.fn(async () => {});
    const rawCache: CacheAdapter = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      clear: clearSpy,
      zadd: async () => {},
      zrangebyscore: async () => [],
      zrem: async () => {},
      setIfNotExists: async () => true,
    };

    const wrapped = wrapCache(rawCache, makeCtx({ cache: true }, scopeA));
    await expect(wrapped.clear('a'.repeat(257))).rejects.toThrow(PermissionError);
    await expect(wrapped.clear('bad\0pat')).rejects.toThrow(PermissionError);
    await expect(wrapped.clear('bad\npat')).rejects.toThrow(PermissionError);
    await wrapped.clear('foo****bar');
    expect(clearSpy).toHaveBeenCalledWith('v1/t:tenant-a/p:proj-a/pl:plugin-a/foo*bar');

    const mem = new InMemoryCache();
    await mem.set('user.session:1', 'a');
    await mem.set('user_session:1', 'b');
    await mem.clear('user.session:*');
    expect(await mem.get('user.session:1')).toBeNull();
    expect(await mem.get('user_session:1')).toBe('b');

    const longKey = `${'a'.repeat(120)}c`;
    await mem.set(longKey, 'stay');
    const started = Date.now();
    await mem.clear('a*a*a*a*a*a*a*a*a*a*a*a*b');
    expect(Date.now() - started).toBeLessThan(200);
    expect(await mem.get(longKey)).toBe('stay');
  });

  // case: S-382.4
  it('scopes notifier emit and subscribe by tenantId and projectId and passes scope through createGovernedPlatformServices', async () => {
    let listener: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    const rawNotifier: INotifier = {
      notify: vi.fn(async (event) => {
        await listener?.(event as unknown as Record<string, unknown>);
      }),
      subscribe: vi.fn((_filter, handler) => {
        listener = handler as unknown as typeof listener;
        return () => {};
      }),
    };
    const a = wrapNotifier(rawNotifier, makeCtx({ notifier: { emit: true, subscribe: { sources: ['*'] } } }, scopeA));
    const b = wrapNotifier(rawNotifier, makeCtx({ notifier: { emit: true, subscribe: { sources: ['*'] } } }, scopeB));

    const seenByA: unknown[] = [];
    a.subscribe({} as never, async (e) => { seenByA.push(e); });
    await b.notify({ title: 'from-b' } as never);
    await a.notify({ title: 'from-a' } as never);
    expect(seenByA).toHaveLength(1);
    expect((seenByA[0] as { title: string }).title).toBe('from-a');

    const basePlatform = createMockPlatform();
    const rawCacheSet = vi.fn(async () => {});
    const mockPlatform: PlatformServices = { ...basePlatform, cache: { ...basePlatform.cache, set: rawCacheSet } };
    const governed = createGovernedPlatformServices(mockPlatform, { platform: { cache: true } }, 'plugin-a', scopeA);
    await governed.cache.set('k', 'v');
    expect(rawCacheSet).toHaveBeenCalledWith('v1/t:tenant-a/p:proj-a/pl:plugin-a/k', 'v', undefined);
  });

  // case: S-382.4
  it('uses bounded 34-byte hashed collection names in scoped mode and prefixes leading-digit unscoped owners', async () => {
    const rawDb = createInMemoryDocumentDatabase();
    const spy = vi.spyOn(rawDb, 'ensureCollection');
    const scoped = wrapDocumentDatabase(
      rawDb,
      'very-long-plugin-name-that-would-exceed-postgres-identifier-limit',
      { platform: { database: { document: { owns: ['very_long_collection_name'], ddl: { ownCollections: true } } } } },
      scopeA,
    );
    await scoped.ensureCollection('very_long_collection_name');
    const scopedName = spy.mock.calls[0]![0];
    expect(scopedName).toMatch(/^s_[0-9a-f]{32}$/);
    expect(scopedName.length).toBe(34);

    const unscoped = wrapDocumentDatabase(
      rawDb,
      '123plugin',
      { platform: { database: { document: { owns: ['items'], ddl: { ownCollections: true } } } } },
    );
    await unscoped.ensureCollection('items');
    expect(spy.mock.calls[1]![0]).toBe('p_123plugin__items');
    await rawDb.close();
  });

  // case: S-384.3
  it('computes host IPC adapter allowlist without processExecutor and avoids double-prefixing with alreadyGoverned', async () => {
    expect(computeAllowedIpcAdapters({})).toEqual(['logger']);
    const fullAllowed = computeAllowedIpcAdapters({
      platform: {
        cache: true,
        storage: true,
        vectorStore: true,
        database: { document: { owns: ['a'] }, kvStore: {} },
        llm: true,
        embeddings: true,
        events: true,
        analytics: true,
        analyticsRead: { types: ['x'] },
        activity: { read: true },
      },
      shell: { allow: ['echo'] },
      invoke: { allow: ['other'] },
    });
    expect(fullAllowed).not.toContain('processExecutor');
    expect(fullAllowed).toEqual(expect.arrayContaining([
      'logger', 'cache', 'storage', 'vectorStore', 'database.document',
      'database.kv', 'llm', 'embeddings', 'eventBus', 'analytics',
      'analyticsReadHost', 'activityHost', 'invoke',
    ]));

    const store = new Map<string, unknown>();
    const rawPlatform: PlatformServices = {
      ...createMockPlatform(),
      cache: {
        async get<T>(k: string) { return (store.get(k) as T) ?? null; },
        async set(k: string, v: unknown) { store.set(k, v); },
        async delete(k: string) { store.delete(k); },
        async clear() { store.clear(); },
        async zadd() {},
        async zrangebyscore() { return []; },
        async zrem() {},
        async setIfNotExists() { return true; },
      },
    };

    const descriptor = {
      hostType: 'rest' as const,
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-1',
      mode: 'secured' as const,
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: { state: { namespaces: ['my:*'] } },
      hostContext: {
        host: 'rest' as const,
        method: 'GET',
        path: '/x',
        requestId: 'req-1',
        traceId: 'trace-1',
        securedMode: true,
      },
    };

    const { governed, allowedAdapters } = createHostGovernedIpcPlatform(rawPlatform as unknown as PlatformServices, descriptor);
    expect(governed.processExecutor).toBeUndefined();
    expect(allowedAdapters).toEqual(['logger', 'cache']);
    // Non-state cache keys must still be denied on the host state-only cache wrapper.
    await expect(governed.cache.get('other:key')).rejects.toThrow(PermissionError);

    const { context } = createPluginContextV3({
      descriptor,
      platform: governed as unknown as PlatformServices,
      ui: createMockUI(),
      cwd: '/tmp',
      alreadyGoverned: true,
    });
    await context.api.state.set('cursor', 7);
    await context.api.state.set('pref', 'dark', undefined, { scope: 'user' });
    expect(store.get('v1/t:tenant-a/p:proj-a/pl:plugin-a/state:cursor')).toBe(7);
    expect(store.get('v1/t:tenant-a/p:proj-a/pl:plugin-a/u:alice/state:pref')).toBe('dark');
  });

  // case: S-382.5
  it('guards user-scoped StateAPI when alreadyScopedCache is true and requires explicit cache/state grant in context-factory', async () => {
    const mockCache: CacheAdapter = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      zadd: vi.fn(async () => {}),
      zrangebyscore: vi.fn(async () => []),
      zrem: vi.fn(async () => {}),
      setIfNotExists: vi.fn(async () => true),
    };
    const securedNoUser = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 't',
      projectId: 'p',
      actorType: 'plugin',
      principalId: 'pl',
    });
    const stateNoUser = createStateAPI({
      pluginId: 'pl',
      scope: securedNoUser,
      alreadyScopedCache: true,
      cache: mockCache,
    });
    await expect(stateNoUser.get('k', { scope: 'user' })).rejects.toThrow(PermissionError);

    const platform: PlatformServices = { ...createMockPlatform(), cache: mockCache };
    const { context } = createPluginContextV3({
      descriptor: {
        hostType: 'cli',
        pluginId: 'pl',
        pluginVersion: '1.0.0',
        requestId: 'r1',
        permissions: {},
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      platform,
      ui: createMockUI(),
      cwd: '/tmp',
    });
    await expect(context.api.state.get('k')).rejects.toThrow(PermissionError);
  });
});
