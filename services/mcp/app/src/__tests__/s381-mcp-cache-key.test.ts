import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ICache } from '@kb-labs/core-platform';
import type { CliCommandDecl, IEntityRegistry, ManifestV3, RegistrySnapshot } from '@kb-labs/plugin-contracts';
import type { Permits } from '../mcp/authz.js';
import { resolveVisibleTools, toolsCacheKey, TOOLS_CACHE_TTL_MS } from '../mcp/request-handler.js';

function makeCache(): ICache & { store: Map<string, unknown>; get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> } {
  const store = new Map<string, unknown>();
  const get = vi.fn(async (key: string) => (store.has(key) ? store.get(key) : null));
  const set = vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  const del = vi.fn(async (key: string) => {
    store.delete(key);
  });
  const clear = vi.fn(async () => {
    store.clear();
  });
  return {
    store,
    get: get as ICache['get'] & ReturnType<typeof vi.fn>,
    set: set as ICache['set'] & ReturnType<typeof vi.fn>,
    delete: del,
    clear,
    zadd: vi.fn(async () => {}),
    zrangebyscore: vi.fn(async () => []),
    zrem: vi.fn(async () => {}),
    setIfNotExists: vi.fn(async (key: string, value: unknown) => {
      if (store.has(key)) { return false; }
      store.set(key, value);
      return true;
    }),
  };
}

function cmd(path: string, operationType: CliCommandDecl['operationType']): CliCommandDecl {
  return { path, describe: `does ${path}`, handler: `dist/commands/${path.replace(/\s+/g, '-')}.js`, operationType };
}

function makeRegistry(commands: CliCommandDecl[]): IEntityRegistry & { snapshot: ReturnType<typeof vi.fn> } {
  const manifest: ManifestV3 = { schema: 'kb.plugin/3', id: 'mind', version: '1.0.0', cli: { commands } };
  const snap = {
    manifests: [{ pluginId: 'mind', manifest, pluginRoot: '/plugins/mind', source: { kind: 'local', path: '/plugins/mind' } }],
  } as unknown as RegistrySnapshot;
  const snapshot = vi.fn(() => snap);
  return { snapshot } as unknown as IEntityRegistry & { snapshot: ReturnType<typeof vi.fn> };
}

const allowAll: Permits = () => true;
const allowReadOnly: Permits = (op) => op === 'read';

describe('S-381.3 MCP tool listing cache key isolation', () => {
  let cache: ReturnType<typeof makeCache>;

  beforeEach(() => {
    cache = makeCache();
  });

  // case: S-381.3
  it('isolates cached tool listings for distinct authenticated identities with no Authorization header', async () => {
    const registry = makeRegistry([cmd('mind search', 'read'), cmd('mind deploy', 'execute')]);
    const cacheScope = '/projects/shared';
    const aliceKey = JSON.stringify({ t: 'acme', u: 'alice', ty: 'user', s: 'browser-session', p: ['*'] });
    const bobKey = JSON.stringify({ t: 'acme', u: 'bob', ty: 'user', s: 'browser-session', p: ['read'] });

    const aliceTools = await resolveVisibleTools({
      permits: allowAll,
      authHeader: undefined,
      identityCacheKey: aliceKey,
      callerPermissions: ['*'],
      tenantId: 'acme',
      cacheScope,
      registry,
      cache,
    });
    const bobTools = await resolveVisibleTools({
      permits: allowReadOnly,
      authHeader: undefined,
      identityCacheKey: bobKey,
      callerPermissions: ['read'],
      tenantId: 'acme',
      cacheScope,
      registry,
      cache,
    });

    expect(aliceTools.map((t) => t.name)).toEqual(['mind__mind_search', 'mind__mind_deploy']);
    expect(bobTools.map((t) => t.name)).toEqual(['mind__mind_search']);
    expect(registry.snapshot).toHaveBeenCalledTimes(2);

    const anonBucket = toolsCacheKey(null, cacheScope);
    const aliceBucket = toolsCacheKey(aliceKey, cacheScope);
    const bobBucket = toolsCacheKey(bobKey, cacheScope);

    expect(aliceBucket).not.toBe(anonBucket);
    expect(bobBucket).not.toBe(anonBucket);
    expect(aliceBucket).not.toBe(bobBucket);
    expect(cache.store.has(anonBucket)).toBe(false);
    expect(cache.set).toHaveBeenCalledWith(aliceBucket, aliceTools, TOOLS_CACHE_TTL_MS);
    expect(cache.set).toHaveBeenCalledWith(bobBucket, bobTools, TOOLS_CACHE_TTL_MS);
  });

  // case: S-381.3
  it('falls back to tenantId and sorted callerPermissions when no Authorization header or identityCacheKey is provided', async () => {
    const registry = makeRegistry([cmd('mind search', 'read'), cmd('mind deploy', 'execute')]);
    const cacheScope = '/projects/shared';

    const tenantATools = await resolveVisibleTools({
      permits: allowAll,
      authHeader: undefined,
      callerPermissions: ['write', 'read'],
      tenantId: 'tenant-a',
      cacheScope,
      registry,
      cache,
    });
    const tenantBTools = await resolveVisibleTools({
      permits: allowReadOnly,
      authHeader: undefined,
      callerPermissions: ['read'],
      tenantId: 'tenant-b',
      cacheScope,
      registry,
      cache,
    });

    expect(tenantATools.map((t) => t.name)).toEqual(['mind__mind_search', 'mind__mind_deploy']);
    expect(tenantBTools.map((t) => t.name)).toEqual(['mind__mind_search']);
    expect(registry.snapshot).toHaveBeenCalledTimes(2);

    const anonBucket = toolsCacheKey(null, cacheScope);
    const tenantABucket = toolsCacheKey(JSON.stringify({ t: 'tenant-a', p: ['read', 'write'] }), cacheScope);
    const tenantBBucket = toolsCacheKey(JSON.stringify({ t: 'tenant-b', p: ['read'] }), cacheScope);

    expect(tenantABucket).not.toBe(anonBucket);
    expect(tenantBBucket).not.toBe(anonBucket);
    expect(tenantABucket).not.toBe(tenantBBucket);
    expect(cache.store.has(anonBucket)).toBe(false);
  });

  // case: S-381.3
  it('keeps anonymous callers in the anonymous bucket even if identityCacheKey is provided', async () => {
    const registry = makeRegistry([cmd('mind search', 'read')]);
    const cacheScope = '/projects/shared';
    const spoofedKey = JSON.stringify({ t: 'acme', u: 'alice', ty: 'user', s: 'browser-session', p: ['*'] });

    const tools = await resolveVisibleTools({
      permits: null,
      authHeader: undefined,
      identityCacheKey: spoofedKey,
      cacheScope,
      registry,
      cache,
    });

    expect(tools).toEqual([]);
    expect(registry.snapshot).not.toHaveBeenCalled();
    expect(cache.set).toHaveBeenCalledWith(toolsCacheKey(null, cacheScope), [], TOOLS_CACHE_TTL_MS);
  });
});
