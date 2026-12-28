/**
 * @module @kb-labs/adapters-redis
 * Redis adapter implementing ICache interface.
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-redis';
 *
 * const cache = createAdapter({
 *   host: 'localhost',
 *   port: 6379,
 * });
 *
 * await cache.set('user:123', { name: 'Alice' }, 60000); // TTL 60s
 * const user = await cache.get('user:123');
 * await cache.delete('user:123');
 * await cache.clear('user:*');
 * ```
 */

import Redis, { type RedisOptions } from "ioredis";
import type { ICache } from "@kb-labs/sdk/adapters";
import type { ILogger } from "@kb-labs/sdk/adapters";
import { AdapterOperationError } from "@kb-labs/sdk";

// Re-export manifest
export { manifest } from "./manifest.js";

/**
 * Configuration for Redis cache adapter.
 */
export interface RedisCacheConfig extends RedisOptions {
  /** Redis host (default: 'localhost') */
  host?: string;
  /** Redis port (default: 6379) */
  port?: number;
  /** Redis connection URL — takes precedence over host/port (e.g. 'redis://kb-redis:6379') */
  url?: string;
  /** Key prefix for all cache keys (default: 'kb:') */
  keyPrefix?: string;
  /** Graceful quit timeout in ms before forcing disconnect (default: 2000) */
  quitTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES_PER_REQUEST = 3;
const DEFAULT_ENABLE_OFFLINE_QUEUE = false;
const DEFAULT_QUIT_TIMEOUT_MS = 2_000;
const SCAN_COUNT = 100;
const DELETE_BATCH_SIZE = 500;

const REFRESH_IF_EQUALS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false or current ~= ARGV[1] then
  return 0
end
if ARGV[2] ~= '' then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

const DELETE_IF_EQUALS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false or current ~= ARGV[1] then
  return 0
end
return redis.call('DEL', KEYS[1])
`;

const REPLACE_IF_EQUALS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current == false or current ~= ARGV[1] then
  return 0
end
if ARGV[3] ~= '' then
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
else
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
end
return 1
`;

function validateTtlMs(ttl: number | undefined): number | undefined {
  if (ttl === undefined) {
    return undefined;
  }
  if (
    typeof ttl !== "number" ||
    !Number.isFinite(ttl) ||
    !Number.isInteger(ttl) ||
    ttl <= 0
  ) {
    throw new RangeError(
      `Redis cache TTL must be a finite positive integer in milliseconds, got ${String(ttl)}`,
    );
  }
  return ttl;
}

function serializeValue(value: unknown): string {
  if (value === undefined) {
    throw new TypeError("Cannot store undefined value in Redis cache");
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Cannot serialize cache value to JSON");
  }
  return serialized;
}

function escapeGlob(literal: string): string {
  return literal.replace(/([*?[\]\\])/g, "\\$1");
}

/**
 * Redis implementation of ICache interface.
 */
export class RedisCacheAdapter implements ICache {
  private client: Redis;
  private keyPrefix: string;
  private readonly quitTimeoutMs: number;
  private readonly logger?: ILogger;
  private connectPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private closed = false;

  constructor(config: RedisCacheConfig = {}, logger?: ILogger) {
    const { url, keyPrefix, quitTimeoutMs, ...redisOptions } = config;
    this.keyPrefix = keyPrefix ?? "kb:";
    this.quitTimeoutMs = quitTimeoutMs ?? DEFAULT_QUIT_TIMEOUT_MS;
    this.logger = logger;

    const baseOptions: RedisOptions = {
      lazyConnect: true,
      connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
      commandTimeout: DEFAULT_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: DEFAULT_MAX_RETRIES_PER_REQUEST,
      enableOfflineQueue: DEFAULT_ENABLE_OFFLINE_QUEUE,
      ...redisOptions,
      keyPrefix: this.keyPrefix,
    };

    if (url) {
      this.client = new Redis(url, baseOptions);
    } else {
      this.client = new Redis({
        host: redisOptions.host ?? "localhost",
        port: redisOptions.port ?? 6379,
        ...baseOptions,
      });
    }

    this.client.on("error", (error) => {
      this.logger?.error("Redis cache connection error", error, {
        adapter: "redis",
        operation: "connection",
        endpoint: url
          ? "configured-url"
          : `${redisOptions.host ?? "localhost"}:${redisOptions.port ?? 6379}`,
      });
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new Error("Redis cache adapter is closed.");
    }
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }
    if (
      (this.client.status === "wait" || this.client.status === "connecting") &&
      typeof this.client.connect === "function"
    ) {
      this.connectPromise = this.client.connect().finally(() => {
        this.connectPromise = undefined;
      });
      await this.connectPromise;
    }
  }

  private async run<T>(operation: string, action: () => Promise<T>): Promise<T> {
    try {
      await this.ensureConnected();
      return await action();
    } catch (error) {
      throw new AdapterOperationError(
        "cache",
        operation,
        "Redis cache operation failed.",
        error,
      );
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const value = await this.run("get", () => this.client.get(key));
    if (value === null) {
      return null;
    }

    try {
      return JSON.parse(value) as T;
    } catch {
      // If not JSON, return as-is (cast to T)
      return value as T;
    }
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const serialized = serializeValue(value);
    const ttlMs = validateTtlMs(ttl);

    if (ttlMs !== undefined) {
      await this.run("set", () => this.client.set(key, serialized, "PX", ttlMs));
    } else {
      await this.run("set", () => this.client.set(key, serialized));
    }
  }

  async delete(key: string): Promise<void> {
    await this.run("delete", () => this.client.del(key));
  }

  async clear(pattern?: string): Promise<void> {
    if (this.keyPrefix === "" && (!pattern || pattern === "*")) {
      throw new AdapterOperationError(
        "cache",
        "clear",
        "Refusing unscoped Redis clear when keyPrefix is empty; configure a non-empty keyPrefix or pass a scoped pattern.",
      );
    }
    const fullPattern = `${escapeGlob(this.keyPrefix)}${pattern || "*"}`;
    let cursor = "0";

    do {
      const [nextCursor, keys] = await this.run("clear", () =>
        this.client.scan(cursor, "MATCH", fullPattern, "COUNT", SCAN_COUNT),
      );
      cursor = nextCursor;

      if (keys.length > 0) {
        await this.deleteScannedKeys(keys);
      }
    } while (cursor !== "0");
  }

  private async deleteScannedKeys(keys: string[]): Promise<void> {
    // Remove prefix before deleting so ioredis does not double-prefix.
    const keysWithoutPrefix = keys
      .filter((k) => k.startsWith(this.keyPrefix))
      .map((k) => k.slice(this.keyPrefix.length));

    for (let i = 0; i < keysWithoutPrefix.length; i += DELETE_BATCH_SIZE) {
      const batch = keysWithoutPrefix.slice(i, i + DELETE_BATCH_SIZE);
      if (batch.length === 0) {
        continue;
      }
      await this.run("clear", () =>
        typeof this.client.unlink === "function"
          ? this.client.unlink(...batch)
          : this.client.del(...batch),
      );
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Sorted Set Operations
  // ═══════════════════════════════════════════════════════════════════════

  async zadd(key: string, score: number, member: string): Promise<void> {
    await this.run("zadd", () => this.client.zadd(key, score, member));
  }

  async zrangebyscore(
    key: string,
    min: number,
    max: number,
  ): Promise<string[]> {
    return this.run("zrangebyscore", () =>
      this.client.zrangebyscore(key, min, max),
    );
  }

  async zrem(key: string, member: string): Promise<void> {
    await this.run("zrem", () => this.client.zrem(key, member));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Atomic Operations
  // ═══════════════════════════════════════════════════════════════════════

  async setIfNotExists<T>(
    key: string,
    value: T,
    ttl?: number,
  ): Promise<boolean> {
    const serialized = serializeValue(value);
    const ttlMs = validateTtlMs(ttl);

    if (ttlMs !== undefined) {
      const result = await this.run("setIfNotExists", () =>
        this.client.set(key, serialized, "PX", ttlMs, "NX"),
      );
      return result === "OK";
    }
    const result = await this.run("setIfNotExists", () =>
      this.client.set(key, serialized, "NX"),
    );
    return result === "OK";
  }

  async refreshIfEquals(
    key: string,
    expectedValue: unknown,
    ttl?: number,
  ): Promise<boolean> {
    if (expectedValue === undefined) {
      return false;
    }
    const serializedExpected = serializeValue(expectedValue);
    const ttlMs = validateTtlMs(ttl);
    const result = await this.run("refreshIfEquals", () =>
      this.client.eval(
        REFRESH_IF_EQUALS_SCRIPT,
        1,
        key,
        serializedExpected,
        ttlMs !== undefined ? String(ttlMs) : "",
      ),
    );
    return Number(result) === 1;
  }

  async deleteIfEquals(
    key: string,
    expectedValue: unknown,
  ): Promise<boolean> {
    if (expectedValue === undefined) {
      return false;
    }
    const serializedExpected = serializeValue(expectedValue);
    const result = await this.run("deleteIfEquals", () =>
      this.client.eval(DELETE_IF_EQUALS_SCRIPT, 1, key, serializedExpected),
    );
    return Number(result) === 1;
  }

  async replaceIfEquals(
    key: string,
    expectedValue: unknown,
    nextValue: unknown,
    ttl?: number,
  ): Promise<boolean> {
    if (expectedValue === undefined) {
      return false;
    }
    const serializedExpected = serializeValue(expectedValue);
    const serializedNext = serializeValue(nextValue);
    const ttlMs = validateTtlMs(ttl);
    const result = await this.run("replaceIfEquals", () =>
      this.client.eval(
        REPLACE_IF_EQUALS_SCRIPT,
        1,
        key,
        serializedExpected,
        serializedNext,
        ttlMs !== undefined ? String(ttlMs) : "",
      ),
    );
    return Number(result) === 1;
  }

  /**
   * Close Redis connection with a bounded quit timeout and forced disconnect fallback.
   * Safe to call multiple times (idempotent).
   */
  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.client.quit(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error("Redis quit timed out"));
            }, this.quitTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        try {
          this.client.disconnect();
        } catch {
          // Ignore disconnect errors during shutdown
        }
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    })();
    return this.closePromise;
  }

  /**
   * Dispose alias for {@link close}.
   */
  async dispose(): Promise<void> {
    return this.close();
  }

  /**
   * Close Redis connection (alias for {@link close}).
   * Call this on app shutdown.
   */
  async disconnect(): Promise<void> {
    return this.close();
  }
}

/**
 * Create Redis cache adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(config?: RedisCacheConfig, deps: { logger?: ILogger } = {}): RedisCacheAdapter {
  return new RedisCacheAdapter(config, deps.logger);
}

// Default export for direct import
export default createAdapter;
// test
