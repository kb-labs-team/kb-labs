/**
 * @module @kb-labs/adapters-log-ringbuffer
 * In-memory ring buffer adapter for real-time log streaming.
 *
 * Features:
 * - Fixed-size circular buffer (default 1000 logs)
 * - Time-to-live expiration (default 1 hour)
 * - Real-time subscription support
 * - Automatic eviction of oldest logs
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-log-ringbuffer';
 *
 * const buffer = createAdapter({
 *   maxSize: 1000,
 *   ttl: 3600000, // 1 hour
 * });
 *
 * // Append logs
 * buffer.append({
 *   timestamp: Date.now(),
 *   level: 'info',
 *   message: 'Server started',
 *   fields: {},
 *   source: 'rest-api',
 * });
 *
 * // Subscribe to real-time stream
 * const unsubscribe = buffer.subscribe((log) => {
 *   console.log('New log:', log);
 * });
 *
 * // Query logs
 * const recentErrors = buffer.query({ level: 'error' });
 * console.log(recentErrors);
 *
 * // Clean up
 * unsubscribe();
 * ```
 */

import { LOG_CONTEXT_FIELDS } from "@kb-labs/sdk/adapters";
import type {
  ILogRingBuffer,
  LogRingBufferConfig,
  LogRecord,
  LogQuery,
} from "@kb-labs/sdk/adapters";

// Re-export manifest
export { manifest } from "./manifest.js";

/**
 * In-memory ring buffer for log streaming.
 *
 * Implementation details:
 * - Uses circular array for O(1) append
 * - Lazy TTL eviction (on query/append)
 * - No locks needed (single-threaded Node.js)
 * - Memory-bounded by maxSize
 */
const DEFAULT_MAX_SIZE = 1000;
const DEFAULT_TTL_MS = 3600000; // 1 hour

function normalizeMaxSize(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_SIZE;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_SIZE;
  }
  return Math.floor(value);
}

function normalizeTtl(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_TTL_MS;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_TTL_MS;
  }
  return value;
}

export class LogRingBufferAdapter implements ILogRingBuffer {
  private buffer: LogRecord[] = [];
  private maxSize: number;
  private ttl: number;
  private subscribers: Set<(record: LogRecord) => void> = new Set();
  private evictions = 0;

  constructor(config: LogRingBufferConfig = {}) {
    this.maxSize = normalizeMaxSize(config.maxSize);
    this.ttl = normalizeTtl(config.ttl);
  }

  /**
   * Append log record to buffer.
   * Evicts oldest log if buffer is full.
   */
  append(record: LogRecord): void {
    // Remove expired logs before adding new one
    this.evictExpired();

    // Add new log
    this.buffer.push(record);

    // Evict oldest if buffer is full
    while (this.buffer.length > this.maxSize) {
      this.buffer.shift();
      this.evictions++;
    }

    // Notify subscribers (real-time streaming)
    this.notifySubscribers(record);
  }

  /**
   * Query logs from buffer with optional filters.
   * Returns logs in reverse chronological order (newest first).
   */
  query(query?: LogQuery): LogRecord[] {
    // Remove expired logs before querying
    this.evictExpired();

    let results = [...this.buffer];

    // Apply filters
    if (query?.levels && query.levels.length > 0) {
      const levelSet = new Set(query.levels);
      results = results.filter((r) => levelSet.has(r.level));
    } else if (query?.level) {
      const minimum = LEVEL_ORDER[query.level];
      results = results.filter((r) => LEVEL_ORDER[r.level] >= minimum);
    }

    if (query?.reasonCode !== undefined) {
      results = results.filter((r) => r.fields.reasonCode === query.reasonCode);
    }

    if (query?.afterCommitSeq !== undefined) {
      results = results.filter((r) => {
        const seq = r.fields._commitSeq;
        return typeof seq === 'number' && seq > query.afterCommitSeq!;
      });
    }

    if (query?.from !== undefined) {
      results = results.filter((r) => r.timestamp >= query.from!);
    }

    if (query?.to !== undefined) {
      results = results.filter((r) => r.timestamp <= query.to!);
    }

    if (query?.source) {
      results = results.filter((r) => r.source === query.source);
    }

    for (const field of LOG_CONTEXT_FIELDS) {
      const value = query?.[field];
      if (value !== undefined) {
        results = results.filter((record) => record.fields[field] === value);
      }
    }

    // Apply limit
    if (query?.limit !== undefined && query.limit > 0) {
      results = results.slice(-query.limit);
    }

    // Return newest first
    return results.reverse();
  }

  /**
   * Subscribe to real-time log events.
   * Callback is invoked synchronously for each new log.
   */
  subscribe(callback: (record: LogRecord) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  /**
   * Get buffer statistics.
   */
  getStats() {
    this.evictExpired();

    return {
      size: this.buffer.length,
      maxSize: this.maxSize,
      oldestTimestamp: this.buffer[0]?.timestamp ?? 0,
      newestTimestamp: this.buffer[this.buffer.length - 1]?.timestamp ?? 0,
      evictions: this.evictions,
    };
  }

  /**
   * Clear all logs from buffer.
   * Useful for testing or manual cleanup.
   */
  clear(): void {
    this.buffer = [];
    this.evictions = 0;
  }

  /** Release buffered records and subscribers. */
  dispose(): void {
    this.clear();
    this.subscribers.clear();
  }

  /**
   * Evict expired logs based on TTL.
   * Called lazily on append/query operations.
   */
  private evictExpired(): void {
    if (this.buffer.length === 0) {
      return;
    }

    const now = Date.now();
    const cutoff = now - this.ttl;

    // Remove logs older than TTL from beginning of buffer
    while (this.buffer.length > 0 && this.buffer[0]!.timestamp < cutoff) {
      this.buffer.shift();
      this.evictions++;
    }
  }

  /**
   * Notify all subscribers about new log.
   */
  private notifySubscribers(record: LogRecord): void {
    this.subscribers.forEach((callback) => {
      try {
        callback(record);
      } catch (error) {
        // Don't let subscriber errors crash the buffer
        console.error("Error in log buffer subscriber:", error);
      }
    });
  }
}

const LEVEL_ORDER = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
} as const;

/**
 * Factory function for creating ring buffer adapter.
 * This is the function called by platform initialization.
 *
 * @param config - Ring buffer configuration
 * @returns Ring buffer adapter instance
 */
export function createAdapter(
  config?: LogRingBufferConfig,
): LogRingBufferAdapter {
  return new LogRingBufferAdapter(config);
}

// Default export for convenience
export default createAdapter;
