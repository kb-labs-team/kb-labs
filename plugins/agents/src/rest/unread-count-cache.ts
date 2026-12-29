import { resolve } from 'node:path';

export const UNREAD_COUNT_CACHE_TTL_MS = 5_000;
export const UNREAD_COUNT_CACHE_MAX_PROJECTS = 64;

interface CacheEntry {
  count: number;
  expiresAt: number;
}

interface UnreadCountCacheStore {
  cache: Map<string, CacheEntry>;
  epochs: Map<string, number>;
}

const GLOBAL_STORE_KEY = '__kb_agent_unread_count_cache__';

function getStore(): UnreadCountCacheStore {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_STORE_KEY]) {
    g[GLOBAL_STORE_KEY] = {
      cache: new Map<string, CacheEntry>(),
      epochs: new Map<string, number>(),
    } satisfies UnreadCountCacheStore;
  }
  return g[GLOBAL_STORE_KEY] as UnreadCountCacheStore;
}

function normalizeRoot(root: string): string {
  return resolve(root);
}

export function getUnreadCountCacheEpoch(root: string): number {
  return getStore().epochs.get(normalizeRoot(root)) ?? 0;
}

export function getCachedUnreadCount(root: string, now = Date.now()): number | undefined {
  const { cache } = getStore();
  const key = normalizeRoot(root);
  const entry = cache.get(key);
  if (!entry) {
    return undefined;
  }
  if (now >= entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  // Refresh LRU recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry.count;
}

export function setCachedUnreadCount(
  root: string,
  count: number,
  expectedEpoch: number,
  startedAt = Date.now(),
): void {
  const { cache, epochs } = getStore();
  const key = normalizeRoot(root);
  if ((epochs.get(key) ?? 0) !== expectedEpoch) {
    return;
  }
  cache.delete(key);
  cache.set(key, { count, expiresAt: startedAt + UNREAD_COUNT_CACHE_TTL_MS });
  while (cache.size > UNREAD_COUNT_CACHE_MAX_PROJECTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

export function invalidateUnreadCountCache(root: string): void {
  const { cache, epochs } = getStore();
  const key = normalizeRoot(root);
  epochs.set(key, (epochs.get(key) ?? 0) + 1);
  cache.delete(key);
  while (epochs.size > UNREAD_COUNT_CACHE_MAX_PROJECTS * 2) {
    const oldest = epochs.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    epochs.delete(oldest);
  }
}
