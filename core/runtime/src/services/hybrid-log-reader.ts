/**
 * @module @kb-labs/core-runtime/services/hybrid-log-reader
 * Hybrid log reader adapter implementation.
 *
 * Strategy:
 * 1. If persistence available → use it (complete historical data)
 * 2. If only buffer available → use it (recent logs only)
 * 3. Graceful degradation if neither available
 */

import { LOG_CONTEXT_FIELDS } from '@kb-labs/core-platform';
import type {
  ILogReader,
  ILogPersistence,
  ILogBuffer,
  LogRecord,
  LogQuery,
  LogQueryOptions,
  LogQueryResult,
  LogSearchOptions,
  LogSearchResult,
  LogStats,
  LogCapabilities,
} from '@kb-labs/core-platform';

/**
 * Hybrid log query service.
 *
 * Automatically selects best backend:
 * - Persistence (if available): complete historical data with FTS
 * - Buffer (if available): recent logs only, fast access
 * - Neither: throws descriptive error
 *
 * @example
 * ```typescript
 * const service = new HybridLogReader(persistence, buffer);
 *
 * // Query logs (uses persistence if available)
 * const result = await service.query({ level: 'error' });
 *
 * // Subscribe to real-time stream (uses buffer)
 * const unsubscribe = service.subscribe((log) => console.log(log));
 * ```
 */
export class HybridLogReader implements ILogReader {
  constructor(
    private persistence?: ILogPersistence,
    private buffer?: ILogBuffer
  ) {}

  /**
   * Query logs with filters and pagination.
   *
   * Strategy:
   * 1. Persistence + buffer merged (both available) — handles flush-interval gap
   * 2. Persistence only (no buffer)
   * 3. Buffer only (no persistence)
   * 4. Error if neither available
   *
   * Merging persistence + buffer is critical when logPersistence batches writes
   * (e.g. flushInterval: 5000ms). Records written during that window are in the
   * buffer but not yet in SQLite, so querying only persistence would miss them.
   */
  async query(
    filters: LogQuery,
    options: LogQueryOptions = {}
  ): Promise<LogQueryResult> {
    if (this.persistence && this.buffer) {
      return this.queryMerged(filters, options);
    }

    // Persistence only (no buffer)
    if (this.persistence) {
      const result = await this.persistence.query(filters, {
        limit: options.limit,
        offset: options.offset,
        sortBy: options.sortBy,
        sortOrder: options.sortOrder,
      });

      return {
        logs: result.logs,
        total: result.total,
        hasMore: result.hasMore,
        source: 'persistence',
      };
    }

    // Buffer only
    if (this.buffer) {
      return this.queryFromBuffer(filters, options);
    }

    // No storage available
    throw new Error(
      'No log storage backend available. Configure logPersistence or logRingBuffer in kb.config.json'
    );
  }

  /**
   * Query both persistence and buffer, merge results by ID (dedup).
   * Buffer records not yet flushed to persistence fill the recency gap.
   * @private
   */
  private async queryMerged(
    filters: LogQuery,
    options: LogQueryOptions
  ): Promise<LogQueryResult> {
    // Flush any pending buffered writes so persistence holds an authoritative,
    // fully paginated snapshot without a hardcoded 2000-row truncation cap.
    await this.persistence!.flush?.().catch(() => {});

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const sortBy = options.sortBy ?? 'timestamp';
    const sortOrder = options.sortOrder ?? 'desc';

    const persistenceResult = await this.persistence!.query(filters, {
      limit,
      offset,
      sortBy,
      sortOrder,
    });

    // Fast path: when persistence can serve full pages or we're past page 0,
    // do not truncate total/hasMore against a small in-memory cap.
    if (persistenceResult.total > limit || offset > 0) {
      return {
        logs: persistenceResult.logs,
        total: persistenceResult.total,
        hasMore: persistenceResult.hasMore,
        source: 'persistence',
      };
    }

    // Small dataset (fits in one page): merge any buffer records not yet persisted
    // (e.g. if persistence flush failed or is backed by an external writer).
    const bufferLogs = this.buffer!.query(filters);
    const persistenceIds = new Set(persistenceResult.logs.map((r) => r.id));
    const extraBufferLogs = bufferLogs.filter((r) => !persistenceIds.has(r.id));
    if (extraBufferLogs.length === 0) {
      return {
        logs: persistenceResult.logs,
        total: persistenceResult.total,
        hasMore: persistenceResult.hasMore,
        source: 'persistence',
      };
    }

    const levelOrder: Record<string, number> = {
      trace: 0,
      debug: 1,
      info: 2,
      warn: 3,
      error: 4,
      fatal: 5,
    };
    const merged: LogRecord[] = [...persistenceResult.logs, ...extraBufferLogs];
    merged.sort((a, b) => {
      const primary = sortBy === 'level'
        ? (levelOrder[a.level] ?? 0) - (levelOrder[b.level] ?? 0)
        : a.timestamp - b.timestamp;
      const cmp = primary !== 0 ? primary : a.id.localeCompare(b.id);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    const page = merged.slice(offset, offset + limit);
    return {
      logs: page,
      total: merged.length,
      hasMore: offset + page.length < merged.length,
      source: 'hybrid',
    };
  }

  /**
   * Get single log by ID.
   *
   * Searches persistence first (complete data), then falls back to buffer for
   * records not yet flushed.
   */
  async getById(id: string): Promise<LogRecord | null> {
    if (this.persistence) {
      const persisted = await this.persistence.getById(id);
      if (persisted) {
        return persisted;
      }
    }

    if (this.buffer) {
      const logs = this.buffer.query({});
      return logs.find((log) => log.id === id) ?? null;
    }

    return null;
  }

  /**
   * Full-text search logs.
   *
   * Uses persistence FTS if available, otherwise simple text matching in buffer.
   */
  async search(
    searchText: string,
    options: LogSearchOptions = {}
  ): Promise<LogSearchResult> {
    // Use persistence FTS if available
    if (this.persistence) {
      return this.persistence.search(searchText, {
        limit: options.limit,
        offset: options.offset,
        filters: options.filters,
      });
    }

    // Fallback: simple text matching in buffer
    if (this.buffer) {
      return this.searchInBuffer(searchText, options);
    }

    throw new Error(
      'No log storage backend available. Configure logPersistence or logRingBuffer in kb.config.json'
    );
  }

  /**
   * Subscribe to real-time log stream.
   *
   * Requires ring buffer. Throws error if not available.
   */
  subscribe(
    callback: (log: LogRecord) => void,
    filters?: LogQuery
  ): () => void {
    if (!this.buffer) {
      throw new Error(
        'Real-time streaming requires ring buffer. Enable streaming in kb.config.json: ' +
        '{ "platform": { "adapters": { "logRingBuffer": "@kb-labs/adapters-log-ringbuffer" } } }'
      );
    }

    // Subscribe to buffer with optional filters (minimum severity matches persistence)
    const levelOrder: Record<string, number> = {
      trace: 0,
      debug: 1,
      info: 2,
      warn: 3,
      error: 4,
      fatal: 5,
    };
    return this.buffer.subscribe((log) => {
      if (filters) {
        if (filters.levels && filters.levels.length > 0) {
          if (!filters.levels.includes(log.level)) {return;}
        } else if (filters.level && (levelOrder[log.level] ?? 0) < (levelOrder[filters.level] ?? 0)) {
          return;
        }
        if (filters.reasonCode !== undefined && log.fields.reasonCode !== filters.reasonCode) {return;}
        if (filters.afterCommitSeq !== undefined) {
          const seq = log.fields._commitSeq;
          if (typeof seq !== 'number' || seq <= filters.afterCommitSeq) {return;}
        }
        if (filters.source && log.source !== filters.source) {return;}
        if (filters.from !== undefined && log.timestamp < filters.from) {return;}
        if (filters.to !== undefined && log.timestamp > filters.to) {return;}
        for (const field of LOG_CONTEXT_FIELDS) {
          const value = filters[field];
          if (value !== undefined && log.fields[field] !== value) {return;}
        }
      }
      callback(log);
    });
  }

  /**
   * Get combined statistics from both backends.
   */
  async getStats(): Promise<LogStats> {
    const stats: LogStats = {};

    // Get buffer stats if available (normalize both ILogBuffer and ILogRingBuffer shapes)
    if (this.buffer) {
      const raw: {
        total?: number;
        bufferSize?: number;
        size?: number;
        maxSize?: number;
        oldestTimestamp: number | null;
        newestTimestamp: number | null;
        evictions?: number;
      } = this.buffer.getStats();

      const bufferStats: NonNullable<LogStats['buffer']> & { evictions?: number } = {
        size: typeof raw.size === 'number' ? raw.size : (raw.total ?? 0),
        maxSize: typeof raw.maxSize === 'number' ? raw.maxSize : (raw.bufferSize ?? 0),
        oldestTimestamp: raw.oldestTimestamp ?? null,
        newestTimestamp: raw.newestTimestamp ?? null,
      };
      if (typeof raw.evictions === 'number') {
        bufferStats.evictions = raw.evictions;
      }
      stats.buffer = bufferStats;
    }

    // Get persistence stats if available
    if (this.persistence) {
      stats.persistence = await this.persistence.getStats();
    }

    return stats;
  }

  /**
   * Check which backends and features are available.
   */
  getCapabilities(): LogCapabilities {
    return {
      hasBuffer: !!this.buffer,
      hasPersistence: !!this.persistence,
      hasSearch: !!this.persistence,    // FTS only in persistence
      hasStreaming: !!this.buffer,      // Streaming only in buffer
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PRIVATE HELPERS
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Query logs from ring buffer (fallback implementation).
   * @private
   */
  private queryFromBuffer(
    filters: LogQuery,
    options: LogQueryOptions
  ): LogQueryResult {
    if (!this.buffer) {
      throw new Error('Buffer not available');
    }

    // Query all matching logs from buffer
    const allLogs = this.buffer.query(filters);

    // Apply sorting
    const sortBy = options.sortBy ?? 'timestamp';
    const sortOrder = options.sortOrder ?? 'desc';

    const sortedLogs = [...allLogs].sort((a, b) => {
      let comparison = 0;

      if (sortBy === 'timestamp') {
        comparison = a.timestamp - b.timestamp;
      } else if (sortBy === 'level') {
        const levelOrder = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, fatal: 5 };
        comparison = levelOrder[a.level] - levelOrder[b.level];
      }

      return sortOrder === 'asc' ? comparison : -comparison;
    });

    // Apply pagination
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const paginatedLogs = sortedLogs.slice(offset, offset + limit);

    return {
      logs: paginatedLogs,
      total: sortedLogs.length,
      hasMore: offset + paginatedLogs.length < sortedLogs.length,
      source: 'buffer',
    };
  }

  /**
   * Search logs in ring buffer (simple text matching).
   * @private
   */
  private searchInBuffer(
    searchText: string,
    options: LogSearchOptions
  ): LogSearchResult {
    if (!this.buffer) {
      throw new Error('Buffer not available');
    }

    // Get all logs from buffer
    const allLogs = this.buffer.query(options.filters ?? {});

    // Simple case-insensitive text matching
    const searchLower = searchText.toLowerCase();
    const filtered = allLogs.filter((log) =>
      log.message.toLowerCase().includes(searchLower)
    );

    // Apply pagination
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const paginated = filtered.slice(offset, offset + limit);

    return {
      logs: paginated,
      total: filtered.length,
      hasMore: offset + paginated.length < filtered.length,
    };
  }
}
