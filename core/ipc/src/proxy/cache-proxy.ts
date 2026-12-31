/**
 * @module @kb-labs/core-ipc/proxy
 * IPC proxy for ICache adapter.
 *
 * This proxy forwards all cache operations to the parent process via IPC.
 * The parent process owns the real cache adapter (e.g., RedisCacheAdapter).
 *
 * Benefits:
 * - Single cache instance (shared across all sandbox workers)
 * - Reduced memory usage (no duplicate Redis connections)
 * - Reduced connection count (5 instead of 250 for 50 workers)
 *
 * @example
 * ```typescript
 * import { CacheProxy, createIPCTransport } from '@kb-labs/core-ipc';
 *
 * // In child process (sandbox worker)
 * const transport = createIPCTransport();
 * const cache = new CacheProxy(transport);
 *
 * // Use like normal ICache
 * await cache.set('key', { foo: 'bar' }, 60000);
 * const value = await cache.get('key');
 * ```
 */

import type { ICache } from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport';
import { RemoteAdapter } from './remote-adapter';
import type { CacheIPCOperation } from '../ipc/adapter-contract.js';

const UNSUPPORTED_ATOMIC_CACHE_METHOD_PATTERN =
  /^Method '(refreshIfEquals|deleteIfEquals|replaceIfEquals)' not found on adapter 'cache'/;

const UNSUPPORTED_RANGE_DELETE_PATTERN =
  /^Method 'zremrangebyscore' (?:not found|is not exposed) on adapter 'cache'/;

function rethrowUnsupportedRangeDeleteError(error: unknown): never {
  if (error instanceof Error && UNSUPPORTED_RANGE_DELETE_PATTERN.test(error.message)) {
    const unsupported = new Error(
      "Cache operation 'zremrangebyscore' is not supported by the remote cache adapter.",
      { cause: error },
    );
    unsupported.name = 'UnsupportedCacheOperationError';
    throw unsupported;
  }
  throw error;
}

function rethrowUnsupportedAtomicCacheError(method: string, error: unknown): never {
  if (error instanceof Error && UNSUPPORTED_ATOMIC_CACHE_METHOD_PATTERN.test(error.message)) {
    const unsupported = new Error(
      `Atomic cache operation '${method}' is not supported by the remote cache adapter. `
        + `Use an ICache adapter implementing '${method}' or configure documentDatabase for concurrency leases.`,
      { cause: error },
    );
    unsupported.name = 'UnsupportedCacheOperationError';
    throw unsupported;
  }
  throw error;
}

/**
 * IPC proxy for ICache adapter.
 *
 * All method calls are forwarded to the parent process via IPC.
 * The parent process executes the call on the real cache adapter
 * (e.g., RedisCacheAdapter) and returns the result.
 *
 * From the caller's perspective, this behaves identically to a
 * local cache - the IPC layer is completely transparent.
 */
export class CacheProxy extends RemoteAdapter<ICache, CacheIPCOperation> implements ICache {
  /**
   * Create a cache proxy.
   *
   * @param transport - IPC transport to communicate with parent
   */
  constructor(transport: ITransport) {
    super('cache', transport);
  }

  /**
   * Get a value from cache.
   *
   * @param key - Cache key
   * @returns Cached value or null if not found/expired
   */
  async get<T>(key: string): Promise<T | null> {
    return (await this.callRemote('get', [key])) as T | null;
  }

  /**
   * Set a value in cache.
   *
   * @param key - Cache key
   * @param value - Value to cache
   * @param ttl - Time to live in milliseconds (optional)
   */
  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    await this.callRemote('set', [key, value, ttl]);
  }

  /**
   * Delete a value from cache.
   *
   * @param key - Cache key
   */
  async delete(key: string): Promise<void> {
    await this.callRemote('delete', [key]);
  }

  /**
   * Clear cache entries matching a pattern.
   *
   * @param pattern - Glob pattern (e.g., 'user:*')
   */
  async clear(pattern?: string): Promise<void> {
    await this.callRemote('clear', [pattern]);
  }

  /**
   * Add member to sorted set with score.
   *
   * @param key - Sorted set key
   * @param score - Numeric score (typically timestamp)
   * @param member - Member to add
   */
  async zadd(key: string, score: number, member: string): Promise<void> {
    await this.callRemote('zadd', [key, score, member]);
  }

  /**
   * Get members from sorted set by score range.
   *
   * @param key - Sorted set key
   * @param min - Minimum score (inclusive)
   * @param max - Maximum score (inclusive)
   * @returns Array of members in score order
   */
  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    return (await this.callRemote('zrangebyscore', [key, min, max])) as string[];
  }

  /**
   * Remove member from sorted set.
   *
   * @param key - Sorted set key
   * @param member - Member to remove
   */
  async zrem(key: string, member: string): Promise<void> {
    await this.callRemote('zrem', [key, member]);
  }

  /**
   * Remove members from sorted set within an inclusive score range.
   *
   * @param key - Sorted set key
   * @param min - Minimum score (inclusive)
   * @param max - Maximum score (inclusive)
   * @returns Number of removed members
   */
  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    try {
      return (await this.callRemote('zremrangebyscore', [key, min, max])) as number;
    } catch (error) {
      rethrowUnsupportedRangeDeleteError(error);
    }
  }

  /**
   * Set key-value pair only if key does not exist (atomic operation).
   *
   * @param key - Cache key
   * @param value - Value to set
   * @param ttl - Time to live in milliseconds (optional)
   * @returns true if value was set, false if key already exists
   */
  async setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    return (await this.callRemote('setIfNotExists', [key, value, ttl])) as boolean;
  }

  /**
   * Extend a key's TTL only if its current non-expired value equals `expectedValue`.
   * Fails closed with `UnsupportedCacheOperationError` when the remote cache
   * adapter does not implement this optional method (never falls back to
   * non-atomic read-modify-write over IPC).
   *
   * @param key - Cache key
   * @param expectedValue - Expected current value
   * @param ttl - Time to live in milliseconds (optional)
   * @returns true if refreshed, false otherwise
   */
  async refreshIfEquals(key: string, expectedValue: unknown, ttl?: number): Promise<boolean> {
    try {
      return (await this.callRemote('refreshIfEquals', [key, expectedValue, ttl])) as boolean;
    } catch (error) {
      rethrowUnsupportedAtomicCacheError('refreshIfEquals', error);
    }
  }

  /**
   * Delete a key only if its current non-expired value equals `expectedValue`.
   * Fails closed with `UnsupportedCacheOperationError` when the remote cache
   * adapter does not implement this optional method (never falls back to
   * non-atomic read-then-delete over IPC).
   *
   * @param key - Cache key
   * @param expectedValue - Expected current value
   * @returns true if deleted, false otherwise
   */
  async deleteIfEquals(key: string, expectedValue: unknown): Promise<boolean> {
    try {
      return (await this.callRemote('deleteIfEquals', [key, expectedValue])) as boolean;
    } catch (error) {
      rethrowUnsupportedAtomicCacheError('deleteIfEquals', error);
    }
  }

  /**
   * Replace a key's value (and optionally its TTL) only if its current
   * non-expired value equals `expectedValue`.
   * Fails closed with `UnsupportedCacheOperationError` when the remote cache
   * adapter does not implement this optional method (never falls back to
   * non-atomic read-modify-write over IPC).
   *
   * @param key - Cache key
   * @param expectedValue - Expected current value
   * @param nextValue - Replacement value
   * @param ttl - Time to live in milliseconds (optional)
   * @returns true if replaced, false otherwise
   */
  async replaceIfEquals(
    key: string,
    expectedValue: unknown,
    nextValue: unknown,
    ttl?: number,
  ): Promise<boolean> {
    try {
      return (await this.callRemote('replaceIfEquals', [
        key,
        expectedValue,
        nextValue,
        ttl,
      ])) as boolean;
    } catch (error) {
      rethrowUnsupportedAtomicCacheError('replaceIfEquals', error);
    }
  }
}

/**
 * Create a Cache proxy with IPC transport.
 *
 * @param transport - IPC transport to use
 * @returns Cache proxy instance
 *
 * @example
 * ```typescript
 * import { createCacheProxy, createIPCTransport } from '@kb-labs/core-ipc';
 *
 * const transport = createIPCTransport();
 * const cache = createCacheProxy(transport);
 * ```
 */
export function createCacheProxy(transport: ITransport): CacheProxy {
  return new CacheProxy(transport);
}
