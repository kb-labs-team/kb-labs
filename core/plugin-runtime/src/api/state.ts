/**
 * State API implementation
 */

import type { StateAPI, CacheAdapter } from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  encodeScopeSegment,
  formatCacheScopePrefix,
  normalizeExecutionScope,
  type ExecutionScope,
} from '../platform/execution-scope.js';

export interface StateScopeOptions {
  scope?: 'project' | 'user';
}

export interface ScopedStateAPI extends StateAPI {
  get<T = unknown>(key: string, opts?: StateScopeOptions): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T, ttlMs?: number, opts?: StateScopeOptions): Promise<void>;
  delete(key: string, opts?: StateScopeOptions): Promise<void>;
  has(key: string, opts?: StateScopeOptions): Promise<boolean>;
  getMany<T = unknown>(keys: string[], opts?: StateScopeOptions): Promise<Map<string, T>>;
  setMany<T = unknown>(
    entries: Map<string, T> | Record<string, T>,
    ttlMs?: number,
    opts?: StateScopeOptions,
  ): Promise<void>;
}

export interface CreateStateAPIOptions {
  pluginId: string;
  tenantId?: string;
  projectId?: string;
  userId?: string;
  scope?: ExecutionScope;
  alreadyScopedCache?: boolean;
  cache: CacheAdapter;
}

const RESERVED_STATE_PREFIXES = ['auth:', 'sys__'] as const;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Create StateAPI with canonical ExecutionScope-aware key prefixing.
 */
export function createStateAPI(options: CreateStateAPIOptions): ScopedStateAPI {
  const { pluginId, cache, alreadyScopedCache = false } = options;
  const resolvedScope = options.scope ?? normalizeExecutionScope({
    mode: 'local',
    tenantId: options.tenantId,
    projectId: options.projectId,
    userId: options.userId,
    actorType: 'plugin',
    principalId: pluginId,
  });

  function validateKey(key: string): void {
    if (typeof key !== 'string' || key.length === 0 || hasControlChar(key)) {
      throw new PermissionError(
        'State key must be a non-empty string without control characters',
        { plugin: pluginId, permission: 'state' },
      );
    }
    if (RESERVED_STATE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      throw new PermissionError(
        `State key '${key}' uses a reserved prefix`,
        { plugin: pluginId, permission: 'state' },
      );
    }
  }

  function prefixKey(key: string, opts?: StateScopeOptions): string {
    validateKey(key);
    if (opts?.scope === 'user') {
      if (alreadyScopedCache) {
        const userId = resolvedScope.userId?.trim();
        if (!userId || (resolvedScope.mode === 'secured' && userId === '_system')) {
          throw new PermissionError(
            'User-scoped cache/state access requires a concrete userId',
            { plugin: pluginId, permission: 'platform.scope.user' },
          );
        }
        return `u:${encodeScopeSegment(userId)}/state:${key}`;
      }
      return `${formatCacheScopePrefix(resolvedScope, { userScoped: true })}state:${key}`;
    }
    if (alreadyScopedCache) {
      return `state:${key}`;
    }
    return `${formatCacheScopePrefix(resolvedScope)}state:${key}`;
  }

  return {
    async get<T = unknown>(key: string, opts?: StateScopeOptions): Promise<T | undefined> {
      const value = await cache.get<T>(prefixKey(key, opts));
      return value ?? undefined;
    },

    async set<T = unknown>(key: string, value: T, ttlMs?: number, opts?: StateScopeOptions): Promise<void> {
      await cache.set(prefixKey(key, opts), value, ttlMs);
    },

    async delete(key: string, opts?: StateScopeOptions): Promise<void> {
      await cache.delete(prefixKey(key, opts));
    },

    async has(key: string, opts?: StateScopeOptions): Promise<boolean> {
      const value = await cache.get(prefixKey(key, opts));
      return value !== null && value !== undefined;
    },

    async getMany<T = unknown>(keys: string[], opts?: StateScopeOptions): Promise<Map<string, T>> {
      const result = new Map<string, T>();
      await Promise.all(
        keys.map(async (key) => {
          const value = await cache.get<T>(prefixKey(key, opts));
          if (value !== null && value !== undefined) {
            result.set(key, value);
          }
        }),
      );
      return result;
    },

    async setMany<T = unknown>(
      entries: Map<string, T> | Record<string, T>,
      ttlMs?: number,
      opts?: StateScopeOptions,
    ): Promise<void> {
      const entriesArray = entries instanceof Map
        ? Array.from(entries.entries())
        : Object.entries(entries);

      await Promise.all(
        entriesArray.map(([key, value]) =>
          cache.set(prefixKey(key, opts), value, ttlMs),
        ),
      );
    },
  } satisfies StateAPI;
}
