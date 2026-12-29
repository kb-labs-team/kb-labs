/**
 * @module @kb-labs/core-platform/adapters/cache
 * Cache abstraction for key-value storage with TTL support.
 */

/**
 * Cache adapter interface.
 * Implementations: @kb-labs/core-redis (production), MemoryCache (noop)
 */
export interface ICache {
  /**
   * Get a value from cache.
   * @param key - Cache key
   * @returns Cached value or null if not found/expired
   */
  get<T>(key: string): Promise<T | null>;

  /**
   * Set a value in cache.
   * @param key - Cache key
   * @param value - Value to cache
   * @param ttl - Time to live in milliseconds (optional)
   */
  set<T>(key: string, value: T, ttl?: number): Promise<void>;

  /**
   * Delete a value from cache.
   * @param key - Cache key
   */
  delete(key: string): Promise<void>;

  /**
   * Clear cache entries matching a pattern.
   * @param pattern - Glob pattern (e.g., 'user:*')
   */
  clear(pattern?: string): Promise<void>;

  // ═══════════════════════════════════════════════════════════════════════
  // Sorted Set Operations (for scheduling, queues, time-series data)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Add member to sorted set with score.
   * @param key - Sorted set key
   * @param score - Numeric score (typically timestamp)
   * @param member - Member to add
   */
  zadd(key: string, score: number, member: string): Promise<void>;

  /**
   * Get members from sorted set by score range.
   * @param key - Sorted set key
   * @param min - Minimum score (inclusive)
   * @param max - Maximum score (inclusive)
   * @returns Array of members in score order
   */
  zrangebyscore(key: string, min: number, max: number): Promise<string[]>;

  /**
   * Remove member from sorted set.
   * @param key - Sorted set key
   * @param member - Member to remove
   */
  zrem(key: string, member: string): Promise<void>;

  /**
   * Remove all members from sorted set with score in `[min, max]` (inclusive).
   * Optional for adapters that do not implement range deletion natively.
   * @returns Number of members removed
   */
  zremrangebyscore?(key: string, min: number, max: number): Promise<number>;

  // ═══════════════════════════════════════════════════════════════════════
  // Atomic Operations (for distributed locking, race-condition prevention)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Set key-value pair only if key does not exist (atomic operation).
   * Used for distributed locking and preventing race conditions.
   * @param key - Cache key
   * @param value - Value to set
   * @param ttl - Time to live in milliseconds (optional)
   * @returns true if value was set, false if key already exists
   */
  setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean>;

  /**
   * Extend a key's TTL only if its current non-expired value strictly equals
   * `expectedValue` (atomic compare-and-refresh operation).
   * Must never create a missing key or overwrite a different value.
   * @param key - Cache key
   * @param expectedValue - Value that must currently be stored at `key`
   * @param ttl - Time to live in milliseconds (optional; preserves existing expiry when omitted)
   * @returns true if the matching live entry was refreshed, false otherwise
   */
  refreshIfEquals?(key: string, expectedValue: unknown, ttl?: number): Promise<boolean>;

  /**
   * Delete a key only if its current non-expired value strictly equals
   * `expectedValue` (atomic compare-and-delete operation).
   * Must never delete a key held by a different value.
   * @param key - Cache key
   * @param expectedValue - Value that must currently be stored at `key`
   * @returns true if the matching live entry was deleted, false otherwise
   */
  deleteIfEquals?(key: string, expectedValue: unknown): Promise<boolean>;

  /**
   * Replace a key's value (and optionally its TTL) only if its current
   * non-expired value strictly equals `expectedValue` (atomic compare-and-swap
   * operation).
   * Must never create a missing/expired key or overwrite a different value.
   * @param key - Cache key
   * @param expectedValue - Value that must currently be stored at `key`
   * @param nextValue - Replacement value to store when `expectedValue` matches
   * @param ttl - Time to live in milliseconds (optional; preserves existing expiry when omitted)
   * @returns true if the matching live entry was replaced, false otherwise
   */
  replaceIfEquals?(
    key: string,
    expectedValue: unknown,
    nextValue: unknown,
    ttl?: number,
  ): Promise<boolean>;
}
