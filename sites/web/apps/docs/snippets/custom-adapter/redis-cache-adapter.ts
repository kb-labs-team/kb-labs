import { defineAdapterManifest, type ICache } from '@kb-labs/sdk/adapters';

export interface PrefixCacheOptions {
  namespace?: string;
}

export const manifest = defineAdapterManifest({
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'prefix-memory-cache',
  name: 'Prefixed In-Memory Cache',
  version: '0.1.0',
  description: 'Minimal typed ICache adapter with TTL expiration',
  type: 'extension',
  implements: 'ICache',
  networkRequired: false,
  configSchema: {
    namespace: {
      type: 'string',
      description: 'Key prefix isolating entries per environment',
      default: 'app',
    },
  },
});

export function createAdapter(config: PrefixCacheOptions = {}): ICache {
  const prefix = `${config.namespace ?? 'app'}:`;
  const store = new Map<string, { value: unknown; expiresAt?: number }>();

  return {
    async get<T>(key: string): Promise<T | null> {
      const entry = store.get(prefix + key);
      if (!entry) return null;
      if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
        store.delete(prefix + key);
        return null;
      }
      return entry.value as T;
    },
    async set<T>(key: string, value: T, ttl?: number): Promise<void> {
      const expiresAt = typeof ttl === 'number' && ttl > 0 ? Date.now() + ttl : undefined;
      store.set(prefix + key, { value, expiresAt });
    },
    async delete(key: string): Promise<void> {
      store.delete(prefix + key);
    },
    async clear(pattern?: string): Promise<void> {
      if (!pattern) {
        store.clear();
        return;
      }
      for (const fullKey of store.keys()) {
        if (fullKey.includes(pattern)) store.delete(fullKey);
      }
    },
    async zadd(): Promise<void> {},
    async zrangebyscore(): Promise<string[]> { return []; },
    async zrem(): Promise<void> {},
    async setIfNotExists(key: string, value: unknown, ttl?: number): Promise<boolean> {
      const existing = await this.get(key);
      if (existing !== null) return false;
      await this.set(key, value, ttl);
      return true;
    },
  };
}
