/**
 * @module @kb-labs/plugin-runtime/platform/__tests__/s382-execution-scope
 *
 * Case tests for S-382: Platform-owned transparent ExecutionScope governance.
 */

import { describe, it, expect, vi } from 'vitest';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type {
  CacheAdapter,
  StorageAdapter,
  VectorStoreAdapter,
  LLMAdapter,
  PlatformServices,
} from '@kb-labs/plugin-contracts';
import {
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import type { LogRecord } from '@kb-labs/core-platform';
import {
  normalizeExecutionScope,
  encodeScopeSegment,
  formatCacheScopePrefix,
  formatStorageScopePrefix,
  encodeSqlIdentifierToken,
  type ExecutionScope,
} from '../execution-scope.js';
import {
  wrapLlm,
  wrapCache,
  wrapStorage,
  wrapVectorStore,
  wrapEventBus,
  wrapLogs,
} from '../adapter-registry.js';
import { wrapDocumentDatabase, wrapKVStore } from '../database-governance.js';
import { applyPluginGovernance } from '../pipeline.js';
import { createStateAPI } from '../../api/state.js';
import { createPluginContextV3 } from '../../context/context-factory.js';
import type { MiddlewareContext } from '../middleware.js';
import { createMockUI, createMockPlatform } from '../../__tests__/test-mocks.js';

function makeCtx(
  platform: Record<string, unknown> = {},
  scope?: ExecutionScope,
  pluginId = scope?.principalId ?? 'plugin-a',
): MiddlewareContext {
  return {
    pluginId,
    permissions: { platform: platform as never },
    lifecycle: { onReady: vi.fn(), onDispose: vi.fn(), on: vi.fn() },
    ...(scope ? { scope } : {}),
  };
}

function makeLogRecord(id: string, fields: Record<string, unknown>, message = 'msg'): LogRecord {
  return {
    id,
    timestamp: Date.now(),
    level: 'info',
    message,
    fields,
    source: 'test',
  };
}

// ─── S-382.1: Scope normalization & encoding ─────────────────────────────────

describe('S-382.1: ExecutionScope normalization and canonical encoding', () => {
  // case: S-382.1
  it('defaults local mode cleanly and fails closed without tenantId in secured mode', () => {
    const local = normalizeExecutionScope({
      mode: 'local',
      actorType: 'plugin',
      principalId: '@kb-labs/notes',
    });
    expect(local).toEqual({
      tenantId: 'local',
      projectId: '_platform',
      userId: 'local-admin',
      actorType: 'plugin',
      principalId: '@kb-labs/notes',
      mode: 'local',
    });

    expect(() =>
      normalizeExecutionScope({
        mode: 'secured',
        actorType: 'plugin',
        principalId: '@kb-labs/notes',
      }),
    ).toThrow(PermissionError);

    const secured = normalizeExecutionScope({
      mode: 'secured',
      tenantId: '  acme  ',
      projectId: 'proj-1',
      actorType: 'app',
      principalId: 'my-app',
    });
    expect(secured.tenantId).toBe('acme');
    expect(secured.projectId).toBe('proj-1');
    expect(secured.userId).toBe('_system');
    expect(() => formatCacheScopePrefix(secured, { userScoped: true })).toThrow(PermissionError);
  });

  // case: S-382.1
  it('rejects control characters and reserved principal prefixes', () => {
    expect(() =>
      normalizeExecutionScope({
        tenantId: 'acme\0evil',
        actorType: 'plugin',
        principalId: 'p',
      }),
    ).toThrow(PermissionError);

    expect(() =>
      normalizeExecutionScope({
        projectId: 'proj\nnewline',
        actorType: 'plugin',
        principalId: 'p',
      }),
    ).toThrow(PermissionError);

    expect(() =>
      normalizeExecutionScope({
        actorType: 'plugin',
        principalId: 'sys__internal',
      }),
    ).toThrow(PermissionError);

    expect(() =>
      normalizeExecutionScope({
        actorType: 'plugin',
        principalId: 'auth:admin',
      }),
    ).toThrow(PermissionError);
  });

  // case: S-382.1
  it('encodes delimiters and produces collision-free SQL tokens', () => {
    expect(encodeScopeSegment('a.b*c:d/e!()\'~')).toBe('a%2Eb%2Ac%3Ad%2Fe%21%28%29%27%7E');

    const scope = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 't.1',
      projectId: 'p:2',
      userId: 'u*3',
      actorType: 'plugin',
      principalId: '@a/b',
    });
    expect(formatCacheScopePrefix(scope)).toBe('v1/t:t%2E1/p:p%3A2/pl:%40a%2Fb/');
    expect(formatCacheScopePrefix(scope, { userScoped: true })).toBe(
      'v1/t:t%2E1/p:p%3A2/u:u%2A3/pl:%40a%2Fb/',
    );
    expect(formatStorageScopePrefix(scope)).toBe('v1/t_t%2E1/p_p%3A2/pl_%40a%2Fb/');

    expect(encodeSqlIdentifierToken('workflow')).toMatch(/^workflow_[0-9a-f]{12}$/);
    expect(encodeSqlIdentifierToken('@a/b')).not.toBe(encodeSqlIdentifierToken('_a_b'));
    expect(encodeSqlIdentifierToken('a__b')).not.toBe(encodeSqlIdentifierToken('a_b'));

    expect(() =>
      normalizeExecutionScope({
        tenantId: 'x'.repeat(129),
        actorType: 'plugin',
        principalId: 'p',
      }),
    ).toThrow(PermissionError);
  });
});

// ─── S-382.2: Storage, cache, and LLM governance ─────────────────────────────

describe('S-382.2: Transparent storage, cache, and LLM governance', () => {
  const scopeA = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    userId: 'user-1',
    actorType: 'plugin',
    principalId: 'plugin-a',
  });
  const scopeB = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 'tenant-b',
    projectId: 'proj-1',
    userId: 'user-2',
    actorType: 'plugin',
    principalId: 'plugin-a',
  });

  // case: S-382.2
  it('blocks storage traversal before perm === true and isolates paths by scope', async () => {
    const blobs = new Map<string, Buffer>();
    const rawStorage: StorageAdapter = {
      async read(p) { return blobs.get(p) ?? null; },
      async write(p, data) { blobs.set(p, Buffer.from(data)); },
      async delete(p) { blobs.delete(p); },
      async exists(p) { return blobs.has(p); },
      async list(prefix) {
        return [...blobs.keys()].filter((k) => k.startsWith(prefix));
      },
    };

    const a = wrapStorage(rawStorage, makeCtx({ storage: true }, scopeA));
    const b = wrapStorage(rawStorage, makeCtx({ storage: true }, scopeB));

    await expect(a.read('/allowed/../secret')).rejects.toThrow(PermissionError);
    await expect(a.write('a\\b', Buffer.from('x'))).rejects.toThrow(PermissionError);
    await expect(a.exists('foo\0bar')).rejects.toThrow(PermissionError);
    await expect(a.list(123 as unknown as string)).rejects.toThrow(PermissionError);

    await a.write('/docs/readme.md', Buffer.from('alpha'));
    await b.write('/docs/readme.md', Buffer.from('beta'));

    expect((await a.read('/docs/readme.md'))?.toString()).toBe('alpha');
    expect((await b.read('/docs/readme.md'))?.toString()).toBe('beta');
    expect(await a.list('/docs/')).toEqual(['/docs/readme.md']);
    expect(await a.list('docs/')).toEqual(['docs/readme.md']);
  });

  // case: S-382.2
  it('isolates cache keys, blocks reserved prefixes, and scopes clear()', async () => {
    const store = new Map<string, unknown>();
    const rawCache: CacheAdapter = {
      async get<T>(k: string) { return (store.get(k) as T) ?? null; },
      async set(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
      clear: vi.fn(async (pattern?: string) => {
        if (!pattern) { store.clear(); return; }
        const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
        for (const k of [...store.keys()]) {
          if (k.startsWith(prefix)) { store.delete(k); }
        }
      }),
      async zadd() {},
      async zrangebyscore() { return []; },
      async zrem() {},
      async setIfNotExists(k, v) {
        if (store.has(k)) { return false; }
        store.set(k, v);
        return true;
      },
    };

    const a = wrapCache(rawCache, makeCtx({ cache: true }, scopeA));
    const b = wrapCache(rawCache, makeCtx({ cache: true }, scopeB));

    for (const bad of ['auth:token', 'sys__secret', 'host:token:1', 'host:enrollment:1', '', 'a\0b']) {
      await expect(a.get(bad)).rejects.toThrow(PermissionError);
    }

    await a.set('greeting', 'hi-a');
    await b.set('greeting', 'hi-b');
    expect(await a.get('greeting')).toBe('hi-a');
    expect(await b.get('greeting')).toBe('hi-b');

    await a.clear('greet*');
    expect(await a.get('greeting')).toBeNull();
    expect(await b.get('greeting')).toBe('hi-b');
    expect(rawCache.clear).toHaveBeenCalledWith(`${formatCacheScopePrefix(scopeA)}greet*`);
  });

  // case: S-382.2
  it('enforces model allowlist in LLM chatWithTools', async () => {
    const rawLlm: LLMAdapter = {
      complete: vi.fn(async () => ({ content: 'ok', usage: { promptTokens: 1, completionTokens: 1 }, model: 'm' })),
      stream: vi.fn(async function* () {}),
      chatWithTools: vi.fn(async () => ({ content: 'tool-ok', usage: { promptTokens: 1, completionTokens: 1 }, model: 'gpt-4o-mini' })),
    };

    const wrapped = wrapLlm(rawLlm, makeCtx({ llm: { models: ['gpt-4o-mini'] } }, scopeA));
    await expect(
      wrapped.chatWithTools!([{ role: 'user', content: 'hi' }], { model: 'gpt-4o', tools: [] }),
    ).rejects.toThrow(PermissionError);
    await expect(
      wrapped.chatWithTools!([{ role: 'user', content: 'hi' }], { model: 'gpt-4o-mini', tools: [] }),
    ).resolves.toMatchObject({ content: 'tool-ok' });
  });
});

// ─── S-382.3: VectorStore fail-closed isolation ──────────────────────────────

describe('S-382.3: VectorStore fail-closed ExecutionScope isolation', () => {
  // case: S-382.3
  it('isolates vectors per scope and filters out untagged or foreign records fail-closed', async () => {
    const scopeA = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-1',
      actorType: 'plugin',
      principalId: 'mind',
    });
    const scopeB = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'tenant-b',
      projectId: 'proj-1',
      actorType: 'plugin',
      principalId: 'mind',
    });

    const records: Array<{ id: string; vector: number[]; score: number; metadata?: Record<string, unknown> }> = [
      { id: 'legacy-untagged', vector: [0.1], score: 0.99, metadata: {} },
    ];
    const rawVector: VectorStoreAdapter = {
      async upsert(vs) {
        for (const v of vs) {
          records.push({ id: v.id, vector: v.vector, score: 0.9, metadata: v.metadata });
        }
      },
      async search() { return records; },
      async delete(ids) {
        for (const id of ids) {
          const idx = records.findIndex((r) => r.id === id);
          if (idx >= 0) { records.splice(idx, 1); }
        }
      },
      async count() { return records.length; },
      async get(ids) { return records.filter((r) => ids.includes(r.id)); },
    };

    const a = wrapVectorStore(rawVector, makeCtx({ vectorStore: true }, scopeA));
    const b = wrapVectorStore(rawVector, makeCtx({ vectorStore: true }, scopeB));

    await a.upsert([{ id: 'doc-1', vector: [0.1], metadata: { title: 'A' } }]);
    await b.upsert([{ id: 'doc-1', vector: [0.1], metadata: { title: 'B' } }]);

    const hitsA = await a.search([0.1], 10);
    const hitsB = await b.search([0.1], 10);

    expect(hitsA.map((h) => h.id)).toEqual(['doc-1']);
    expect(hitsA[0]?.metadata?.['title']).toBe('A');
    expect(hitsB.map((h) => h.id)).toEqual(['doc-1']);
    expect(hitsB[0]?.metadata?.['title']).toBe('B');
  });
});

// ─── S-382.4: EventBus, Logs, DocumentDB, KVStore governance ─────────────────

describe('S-382.4: EventBus, Logs, DocumentDB, and KVStore scope governance', () => {
  const scopeA = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 't-a',
    projectId: 'p-1',
    actorType: 'plugin',
    principalId: '@a/b',
  });
  const scopeOtherCollision = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 't-a',
    projectId: 'p-1',
    actorType: 'plugin',
    principalId: '_a_b',
  });
  const appScope = normalizeExecutionScope({
    mode: 'secured',
    tenantId: 't-a',
    projectId: 'p-1',
    actorType: 'app',
    principalId: 'demo-app',
  });

  // case: S-382.4
  it('blocks reserved EventBus topics, scopes topics, and denies ungranted app actors', async () => {
    const rawBus: PlatformServices['eventBus'] = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
    };

    const pluginBus = wrapEventBus(
      rawBus,
      makeCtx({ events: { publish: ['orders.*'], subscribe: ['orders.created'] } }, scopeA),
    );
    await expect(pluginBus.publish('sys.boot', {})).rejects.toThrow(PermissionError);
    await expect(pluginBus.publish('internal.sync', {})).rejects.toThrow(PermissionError);
    await expect(pluginBus.publish('billing.paid', {})).rejects.toThrow(PermissionError);
    await pluginBus.publish('orders.created', { id: 1 });
    expect(rawBus.publish).toHaveBeenCalledWith('v1.t.t-a.p.p-1.orders.created', { id: 1 });

    expect(() => pluginBus.subscribe('orders.deleted', async () => {})).toThrow(PermissionError);
    pluginBus.subscribe('orders.created', async () => {});
    expect(rawBus.subscribe).toHaveBeenCalledWith('v1.t.t-a.p.p-1.orders.created', expect.any(Function));

    const deniedAppBus = wrapEventBus(rawBus, makeCtx({}, appScope));
    expect(() => deniedAppBus.publish).toThrow(PermissionError);
  });

  // case: S-382.4
  it('scopes Logs reader to tenantId, projectId, and pluginId (tenantId only when logs: true), and denies ungranted apps', async () => {
    const ownLog = makeLogRecord('1', { plugin: '@a/b', tenantId: 't-a', projectId: 'p-1' }, 'own');
    const otherPluginLog = makeLogRecord('2', { pluginId: 'other-plugin', tenantId: 't-a', projectId: 'p-1' }, 'other');
    const otherProjectLog = makeLogRecord('3', { plugin: '@a/b', tenantId: 't-a', projectId: 'p-2' }, 'other-proj');
    const otherTenantLog = makeLogRecord('4', { plugin: '@a/b', tenantId: 't-b', projectId: 'p-1' }, 'other-tenant');
    const allLogs = [ownLog, otherPluginLog, otherProjectLog, otherTenantLog];
    const rawLogs: PlatformServices['logs'] = {
      query: vi.fn(async () => ({ logs: allLogs, total: allLogs.length, hasMore: false, source: 'buffer' as const })),
      getById: vi.fn(async (id: string) => allLogs.find((l) => l.id === id) ?? null),
      search: vi.fn(async () => ({ logs: allLogs, total: allLogs.length, hasMore: false })),
      subscribe: vi.fn((cb: (log: LogRecord) => void) => {
        for (const l of allLogs) { cb(l); }
        return () => {};
      }),
      getStats: vi.fn(async () => ({})),
      getCapabilities: vi.fn(() => ({ hasBuffer: true, hasPersistence: false, hasSearch: true, hasStreaming: true })),
    };

    const scopedLogs = wrapLogs(rawLogs, makeCtx({}, scopeA));
    const q = await scopedLogs.query({});
    expect(rawLogs.query).toHaveBeenCalledWith(
      expect.objectContaining({ plugin: '@a/b', pluginId: '@a/b', tenantId: 't-a', projectId: 'p-1' }),
      undefined,
    );
    expect(q.logs.map((l) => l.id)).toEqual(['1']);
    expect(await scopedLogs.getById('1')).toEqual(ownLog);
    expect(await scopedLogs.getById('2')).toBeNull();
    expect(await scopedLogs.getById('3')).toBeNull();
    expect(await scopedLogs.getById('4')).toBeNull();
    const s = await scopedLogs.search('m');
    expect(s.logs.map((l) => l.id)).toEqual(['1']);
    const received: string[] = [];
    scopedLogs.subscribe((l) => received.push(l.id));
    expect(received).toEqual(['1']);

    const fullLogs = wrapLogs(rawLogs, makeCtx({ logs: true }, appScope));
    const fullResult = await fullLogs.query({});
    expect(fullResult.logs.map((l) => l.id)).toEqual(['1', '2', '3']);

    const deniedAppLogs = wrapLogs(rawLogs, makeCtx({}, appScope));
    expect(() => deniedAppLogs.query).toThrow(PermissionError);
  });

  // case: S-382.4
  it('prevents DocumentDB collisions, blocks sys_* names, scopes grants, and makes close() a no-op', async () => {
    const rawDb = createInMemoryDocumentDatabase();
    const closeSpy = vi.spyOn(rawDb, 'close');

    expect(() =>
      wrapDocumentDatabase(rawDb, '@a/b', { platform: { database: { document: { owns: ['sys'] } } } }, scopeA),
    ).toThrow(PermissionError);
    expect(() =>
      wrapDocumentDatabase(rawDb, '@a/b', { platform: { database: { document: { owns: ['sys_users'] } } } }, scopeA),
    ).toThrow(PermissionError);

    const dbA = wrapDocumentDatabase(
      rawDb,
      '@a/b',
      { platform: { database: { document: { owns: ['items'], ddl: { ownCollections: true } } } } },
      scopeA,
    );
    const dbB = wrapDocumentDatabase(
      rawDb,
      '_a_b',
      { platform: { database: { document: { owns: ['items'], ddl: { ownCollections: true } } } } },
      scopeOtherCollision,
    );

    await dbA.ensureCollection('items');
    await dbB.ensureCollection('items');
    await dbA.insertOne('items', { label: 'from-@a/b' });
    await dbB.insertOne('items', { label: 'from-_a_b' });

    expect((await dbA.find('items', {})).map((d) => (d as unknown as { label: string }).label)).toEqual(['from-@a/b']);
    expect((await dbB.find('items', {})).map((d) => (d as unknown as { label: string }).label)).toEqual(['from-_a_b']);

    // Cross-plugin grant stays inside same tenant+project
    const readerSameTenant = wrapDocumentDatabase(
      rawDb,
      'reader',
      { platform: { database: { document: { access: [{ collection: 'items', owner: '@a/b', ops: ['read'] }] } } } },
      scopeA,
    );
    expect((await readerSameTenant.find('items', {})).map((d) => (d as unknown as { label: string }).label)).toEqual(['from-@a/b']);

    const readerOtherTenant = wrapDocumentDatabase(
      rawDb,
      'reader',
      { platform: { database: { document: { access: [{ collection: 'items', owner: '@a/b', ops: ['read'] }] } } } },
      normalizeExecutionScope({ mode: 'secured', tenantId: 't-other', projectId: 'p-1', actorType: 'plugin', principalId: 'reader' }),
    );
    expect(await readerOtherTenant.find('items', {})).toEqual([]);

    await dbA.close();
    expect(closeSpy).not.toHaveBeenCalled();
    await rawDb.close();
  });

  // case: S-382.4
  it('scopes KVStore keys, rejects auth:/sys: prefixes, filters scan(), and makes close() a no-op', async () => {
    const rawKv = createInMemoryKVStore();
    const closeSpy = vi.spyOn(rawKv, 'close');

    const kvA = wrapKVStore(rawKv, '@a/b', { platform: { database: { kvStore: {} } } }, scopeA);
    const kvB = wrapKVStore(rawKv, '_a_b', { platform: { database: { kvStore: {} } } }, scopeOtherCollision);

    await expect(kvA.set('auth:secret', 1)).rejects.toThrow(PermissionError);
    await expect(kvA.get('sys:config')).rejects.toThrow(PermissionError);

    await kvA.set('k', 'val-a');
    await kvB.set('k', 'val-b');
    expect(await kvA.get('k')).toBe('val-a');
    expect(await kvB.get('k')).toBe('val-b');
    expect(await rawKv.get('v1/t:t-a/p:p-1/pl:%40a%2Fb/k')).toBe('val-a');

    const scanned: string[] = [];
    for await (const entry of kvA.scan('')) {
      scanned.push(entry.key);
    }
    expect(scanned).toEqual(['k']);

    await kvA.close();
    expect(closeSpy).not.toHaveBeenCalled();
    await rawKv.close();
  });
});

// ─── S-382.5: StateAPI + pipeline + context-factory integration ──────────────

describe('S-382.5: StateAPI project/user scoping and context-factory wiring', () => {
  // case: S-382.5
  it('separates project and user state scopes and rejects reserved/invalid keys', async () => {
    const store = new Map<string, unknown>();
    const rawCache: CacheAdapter = {
      async get<T>(k: string) { return (store.get(k) as T) ?? null; },
      async set(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
      async clear() { store.clear(); },
      async zadd() {},
      async zrangebyscore() { return []; },
      async zrem() {},
      async setIfNotExists() { return false; },
    };

    const scope1 = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      userId: 'alice',
      actorType: 'plugin',
      principalId: 'notes',
    });
    const scope2 = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'acme',
      projectId: 'proj-1',
      userId: 'bob',
      actorType: 'plugin',
      principalId: 'notes',
    });

    const stateAlice = createStateAPI({ pluginId: 'notes', scope: scope1, cache: rawCache });
    const stateBob = createStateAPI({ pluginId: 'notes', scope: scope2, cache: rawCache });

    await expect(stateAlice.get('auth:session')).rejects.toThrow(PermissionError);
    await expect(stateAlice.set('sys__flag', true)).rejects.toThrow(PermissionError);
    await expect(stateAlice.set('bad\0key', true)).rejects.toThrow(PermissionError);

    await stateAlice.set('shared', 'project-val');
    await stateAlice.set('pref', 'dark', undefined, { scope: 'user' });
    await stateBob.set('pref', 'light', undefined, { scope: 'user' });

    expect(await stateBob.get('shared')).toBe('project-val');
    expect(await stateAlice.get('pref', { scope: 'user' })).toBe('dark');
    expect(await stateBob.get('pref', { scope: 'user' })).toBe('light');
    expect(store.has('v1/t:acme/p:proj-1/pl:notes/state:shared')).toBe(true);
    expect(store.has('v1/t:acme/p:proj-1/u:alice/pl:notes/state:pref')).toBe(true);
  });

  // case: S-382.5
  it('propagates ExecutionScope through applyPluginGovernance and avoids cache.namespaces collision for api.state', async () => {
    const store = new Map<string, unknown>();
    const platform: PlatformServices = {
      ...createMockPlatform(),
      cache: {
        async get<T>(k: string) { return (store.get(k) as T) ?? null; },
        async set(k: string, v: unknown) { store.set(k, v); },
        async delete(k: string) { store.delete(k); },
        async clear() { store.clear(); },
        async zadd() {},
        async zrangebyscore() { return []; },
        async zrem() {},
        async setIfNotExists() { return false; },
      },
    };

    const scope = normalizeExecutionScope({
      mode: 'secured',
      tenantId: 'tenant-x',
      projectId: 'proj-y',
      actorType: 'plugin',
      principalId: 'my-plugin',
    });
    const governed = applyPluginGovernance(
      platform,
      { platform: { cache: true } },
      'my-plugin',
      [],
      undefined,
      undefined,
      scope,
    );
    await governed.cache.set('k', 'v');
    expect(store.get('v1/t:tenant-x/p:proj-y/pl:my-plugin/k')).toBe('v');

    const { context } = createPluginContextV3({
      descriptor: {
        hostType: 'cli',
        pluginId: 'my-plugin',
        pluginVersion: '1.0.0',
        requestId: 'req-1',
        tenantId: 'tenant-x',
        projectId: 'proj-y',
        permissions: { platform: { cache: { namespaces: ['only:'] } } },
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      platform,
      ui: createMockUI(),
      cwd: '/tmp',
    });

    await expect(context.platform.cache.get('other:key')).rejects.toThrow(PermissionError);
    await context.api.state.set('cursor', 42);
    expect(await context.api.state.get('cursor')).toBe(42);
    expect(store.get('v1/t:tenant-x/p:proj-y/pl:my-plugin/state:cursor')).toBe(42);
  });
});
