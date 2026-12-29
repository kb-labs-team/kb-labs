/**
 * @module @kb-labs/core-platform/noop/adapters/cache
 * In-memory cache implementation.
 */

import type { ICache } from '../../adapters/cache.js';

interface CacheEntry<T> {
  value: T;
  expiresAt: number | null;
}

interface SortedSetMember {
  score: number;
  member: string;
}

function matchesWildcardPattern(rawPattern: string, value: string): boolean {
  const pattern = rawPattern.replace(/\*+/g, '*');
  let p = 0;
  let v = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (v < value.length) {
    if (p < pattern.length && pattern[p] === value[v]) {
      p += 1;
      v += 1;
    } else if (p < pattern.length && pattern[p] === '*') {
      starIdx = p;
      matchIdx = v;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      v = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === '*') {
    p += 1;
  }

  return p === pattern.length;
}

/**
 * In-memory cache with TTL support.
 * Useful for testing and local development.
 */
export class InMemoryCache implements ICache {
  private store = new Map<string, CacheEntry<unknown>>();
  private sortedSets = new Map<string, SortedSetMember[]>();

  async get<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key) as CacheEntry<T> | undefined;

    if (!entry) {
      return null;
    }

    // Check expiration
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }

    return entry.value;
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const expiresAt = ttl ? Date.now() + ttl : null;
    this.store.set(key, { value, expiresAt });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(pattern?: string): Promise<void> {
    if (!pattern) {
      this.store.clear();
      return;
    }

    // Linear non-backtracking wildcard matcher supporting '*' without RegExp compilation
    // so patterns with many wildcards cannot trigger ReDoS and regex metacharacters
    // (like '.') are always matched literally.
    for (const key of this.store.keys()) {
      if (matchesWildcardPattern(pattern, key)) {
        this.store.delete(key);
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Sorted Set Operations
  // ═══════════════════════════════════════════════════════════════════════

  async zadd(key: string, score: number, member: string): Promise<void> {
    let set = this.sortedSets.get(key);
    if (!set) {
      set = [];
      this.sortedSets.set(key, set);
    }

    // Remove existing member if present
    const existingIndex = set.findIndex(m => m.member === member);
    if (existingIndex !== -1) {
      set.splice(existingIndex, 1);
    }

    // Add new member and sort by score
    set.push({ score, member });
    set.sort((a, b) => a.score - b.score);
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return [];
    }

    return set
      .filter(m => m.score >= min && m.score <= max)
      .map(m => m.member);
  }

  async zrem(key: string, member: string): Promise<void> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return;
    }

    const index = set.findIndex(m => m.member === member);
    if (index !== -1) {
      set.splice(index, 1);
    }

    // Clean up empty sets
    if (set.length === 0) {
      this.sortedSets.delete(key);
    }
  }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    const set = this.sortedSets.get(key);
    if (!set) {
      return 0;
    }

    const next = set.filter(m => m.score < min || m.score > max);
    const removed = set.length - next.length;
    if (next.length === 0) {
      this.sortedSets.delete(key);
    } else if (removed > 0) {
      this.sortedSets.set(key, next);
    }
    return removed;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Atomic Operations
  // ═══════════════════════════════════════════════════════════════════════

  async setIfNotExists<T>(key: string, value: T, ttl?: number): Promise<boolean> {
    // Synchronous check-and-insert with no await so concurrent callers sharing
    // this cache instance (even through distinct facade objects such as
    // ProjectScopedCache) cannot both observe an absent/expired key and win.
    const entry = this.store.get(key);
    if (entry) {
      if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
        this.store.delete(key);
      } else if (entry.value !== null) {
        return false;
      }
    }

    const expiresAt = ttl ? Date.now() + ttl : null;
    this.store.set(key, { value, expiresAt });
    return true;
  }

  async refreshIfEquals(key: string, expectedValue: unknown, ttl?: number): Promise<boolean> {
    // Synchronous check-and-update with no await so concurrent callers sharing
    // this cache instance (even through distinct facade objects) cannot
    // resurrect a missing/expired key or overwrite another owner's value.
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    if (entry.value !== expectedValue) {
      return false;
    }
    if (ttl !== undefined) {
      entry.expiresAt = ttl > 0 ? Date.now() + ttl : null;
    }
    return true;
  }

  async deleteIfEquals(key: string, expectedValue: unknown): Promise<boolean> {
    // Synchronous check-and-delete with no await so concurrent callers sharing
    // this cache instance (even through distinct facade objects) cannot delete
    // a replacement owner's value.
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    if (entry.value !== expectedValue) {
      return false;
    }
    this.store.delete(key);
    return true;
  }

  async replaceIfEquals(
    key: string,
    expectedValue: unknown,
    nextValue: unknown,
    ttl?: number,
  ): Promise<boolean> {
    // Synchronous check-and-replace with no await so concurrent callers sharing
    // this cache instance (even through distinct facade objects) cannot
    // resurrect a missing/expired key or overwrite another owner's value.
    const entry = this.store.get(key);
    if (!entry) {
      return false;
    }
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    if (entry.value !== expectedValue) {
      return false;
    }
    const expiresAt = ttl !== undefined ? (ttl > 0 ? Date.now() + ttl : null) : entry.expiresAt;
    this.store.set(key, { value: nextValue, expiresAt });
    return true;
  }

  /**
   * Get the current number of entries (for testing).
   */
  get size(): number {
    return this.store.size;
  }
}
