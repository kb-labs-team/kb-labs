/**
 * @module @kb-labs/adapters-pino/log-ring-buffer
 * Ring buffer for in-memory log storage with real-time streaming
 */

import { LOG_CONTEXT_FIELDS } from "@kb-labs/sdk/adapters";
import type {
  LogRecord,
  LogQuery,
  ILogBuffer,
  LogLevel,
} from "@kb-labs/sdk/adapters";

/**
 * Ring buffer implementation for log storage
 */
export class LogRingBuffer implements ILogBuffer {
  private buffer: LogRecord[] = [];
  private subscribers: Set<(record: LogRecord) => void> = new Set();
  private readonly maxSize: number;
  private readonly maxAge: number;

  constructor(maxSize: number = 1000, maxAge: number = 3600000) {
    this.maxSize =
      typeof maxSize === "number" && Number.isFinite(maxSize)
        ? Math.max(0, Math.floor(maxSize))
        : 1000;
    this.maxAge =
      typeof maxAge === "number" && Number.isFinite(maxAge) && maxAge >= 0
        ? maxAge
        : 3600000; // milliseconds
  }

  /**
   * Append log record to buffer
   */
  append(record: LogRecord): void {
    if (this.maxSize > 0) {
      // Add to buffer
      this.buffer.push(record);

      // Evict old entries by size
      while (this.buffer.length > this.maxSize) {
        this.buffer.shift();
      }

      // Evict old entries by age
      const now = Date.now();
      const cutoff = now - this.maxAge;
      while (this.buffer.length > 0 && this.buffer[0]!.timestamp < cutoff) {
        this.buffer.shift();
      }
    }

    // Notify subscribers
    for (const subscriber of this.subscribers) {
      try {
        subscriber(record);
      } catch (error) {
        // Ignore subscriber errors
        console.error("[LogRingBuffer] Subscriber error:", error);
      }
    }
  }

  /**
   * Query logs with filters
   */
  query(query?: LogQuery): LogRecord[] {
    let results = [...this.buffer];

    if (!query) {
      return results;
    }

    // Filter by time range
    if (query.from !== undefined) {
      results = results.filter((r) => r.timestamp >= query.from!);
    }
    if (query.to !== undefined) {
      results = results.filter((r) => r.timestamp <= query.to!);
    }

    // Filter by source
    if (query.source !== undefined) {
      results = results.filter((r) => r.source === query.source);
    }

    // Filter by level (exact set takes precedence over minimum level)
    if (query.levels && query.levels.length > 0) {
      const levelSet = new Set(query.levels);
      results = results.filter((r) => levelSet.has(r.level));
    } else if (query.level !== undefined) {
      const levels: LogLevel[] = [
        "trace",
        "debug",
        "info",
        "warn",
        "error",
        "fatal",
      ];
      const minLevelIndex = levels.indexOf(query.level);
      if (minLevelIndex === -1) {
        // Fail closed on unknown level strings.
        results = [];
      } else {
        results = results.filter((r) => {
          const recordLevelIndex = levels.indexOf(r.level);
          return recordLevelIndex >= minLevelIndex;
        });
      }
    }

    if (query.reasonCode !== undefined) {
      results = results.filter((r) => r.fields.reasonCode === query.reasonCode);
    }

    if (query.afterCommitSeq !== undefined) {
      results = results.filter((r) => {
        const seq = r.fields._commitSeq;
        return typeof seq === "number" && seq > query.afterCommitSeq!;
      });
    }

    for (const field of LOG_CONTEXT_FIELDS) {
      const value = query[field];
      if (value !== undefined) {
        results = results.filter((record) => record.fields[field] === value);
      }
    }

    // Apply limit
    if (query.limit !== undefined && query.limit > 0) {
      results = results.slice(-query.limit); // Take most recent N
    }

    return results;
  }

  /**
   * Subscribe to real-time log stream
   */
  subscribe(callback: (record: LogRecord) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  /**
   * Find log by ID in buffer
   */
  findById(id: string): LogRecord | undefined {
    return this.buffer.find((record) => record.id === id);
  }

  /**
   * Get buffer statistics
   */
  getStats(): {
    total: number;
    bufferSize: number;
    oldestTimestamp: number | null;
    newestTimestamp: number | null;
  } {
    return {
      total: this.buffer.length,
      bufferSize: this.maxSize,
      oldestTimestamp:
        this.buffer.length > 0 ? this.buffer[0]!.timestamp : null,
      newestTimestamp:
        this.buffer.length > 0
          ? this.buffer[this.buffer.length - 1]!.timestamp
          : null,
    };
  }
}
