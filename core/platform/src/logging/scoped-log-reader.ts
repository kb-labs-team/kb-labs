/**
 * @module @kb-labs/core-platform/logging/scoped-log-reader
 *
 * Server-side scoped log reader ensuring mandatory tenantId, projectId, and
 * optional origin isolation across every query, lookup, relation, stats,
 * export, and summarization call.
 */

import type { ILogPersistence } from "../adapters/log-persistence.js";
import type {
  ILogReader,
  LogQueryOptions,
  LogQueryResult,
  LogSearchOptions,
  LogSearchResult,
  LogStats,
} from "../adapters/log-reader.js";
import type { LogOrigin, LogQuery, LogRecord } from "../adapters/logger.js";

export interface LogAccessScope {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly enforceOrigin?: LogOrigin;
}

export interface LogExportResult {
  readonly logs: LogRecord[];
  readonly truncated: boolean;
  readonly limit: number;
}

export interface ScopedLogReader {
  query(query?: LogQuery, options?: LogQueryOptions): Promise<LogQueryResult>;
  queryCursor(
    query?: LogQuery,
    options?: { limit?: number; cursor?: string },
  ): Promise<{ logs: LogRecord[]; nextCursor?: string; hasMore: boolean }>;
  getById(id: string): Promise<LogRecord | null>;
  getRelated(target: LogRecord, options?: { windowMs?: number; limit?: number }): Promise<LogRecord[]>;
  search(text: string, options?: LogSearchOptions): Promise<LogSearchResult>;
  getStats(): Promise<LogStats>;
  exportRecords(query?: LogQuery, options?: { maxRecords?: number }): Promise<LogExportResult>;
  filterForSummarize(logs: readonly LogRecord[]): LogRecord[];
}

function recordMatchesScope(record: LogRecord, scope: LogAccessScope): boolean {
  if (scope.tenantId !== undefined && record.fields.tenantId !== scope.tenantId) {
    return false;
  }
  if (scope.projectId !== undefined && record.fields.projectId !== scope.projectId) {
    return false;
  }
  if (scope.enforceOrigin !== undefined && record.fields.origin !== scope.enforceOrigin) {
    return false;
  }
  return true;
}

function applyScopeToQuery(query: LogQuery | undefined, scope: LogAccessScope): LogQuery {
  return {
    ...(query ?? {}),
    ...(scope.tenantId !== undefined ? { tenantId: scope.tenantId } : {}),
    ...(scope.projectId !== undefined ? { projectId: scope.projectId } : {}),
    ...(scope.enforceOrigin !== undefined ? { origin: scope.enforceOrigin } : {}),
  };
}

function extractCorrelation(record: LogRecord): {
  requestId?: string;
  traceId?: string;
  executionId?: string;
  sessionId?: string;
} {
  return {
    requestId: typeof record.fields.requestId === "string" ? record.fields.requestId : undefined,
    traceId: typeof record.fields.traceId === "string" ? record.fields.traceId : undefined,
    executionId: typeof record.fields.executionId === "string" ? record.fields.executionId : undefined,
    sessionId: typeof record.fields.sessionId === "string" ? record.fields.sessionId : undefined,
  };
}

export function createScopedLogReader(
  source: { persistence?: ILogPersistence; reader: ILogReader },
  scope: LogAccessScope,
): ScopedLogReader {
  const { persistence, reader } = source;

  const query = async (q?: LogQuery, options?: LogQueryOptions): Promise<LogQueryResult> => {
    const scopedQuery = applyScopeToQuery(q, scope);
    if (persistence) {
      const res = await persistence.query(scopedQuery, options);
      const filtered = res.logs.filter((r) => recordMatchesScope(r, scope));
      return {
        logs: filtered,
        total: filtered.length === res.logs.length ? res.total : filtered.length,
        hasMore: res.hasMore,
        source: "persistence",
      };
    }
    const res = await reader.query(scopedQuery, options);
    const filtered = res.logs.filter((r) => recordMatchesScope(r, scope));
    return {
      ...res,
      logs: filtered,
      total: filtered.length === res.logs.length ? res.total : filtered.length,
    };
  };

  const queryCursor = async (
    q?: LogQuery,
    options?: { limit?: number; cursor?: string },
  ): Promise<{ logs: LogRecord[]; nextCursor?: string; hasMore: boolean }> => {
    const scopedQuery = applyScopeToQuery(q, scope);
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 500));
    if (persistence?.queryCursor) {
      const page = await persistence.queryCursor(scopedQuery, { limit, cursor: options?.cursor });
      return {
        ...page,
        logs: page.logs.filter((r) => recordMatchesScope(r, scope)),
      };
    }
    const offset = options?.cursor ? Math.max(0, Number.parseInt(options.cursor, 10) || 0) : 0;
    const res = await query(scopedQuery, { limit, offset, sortBy: "timestamp", sortOrder: "desc" });
    const nextOffset = offset + res.logs.length;
    return {
      logs: res.logs,
      hasMore: res.hasMore,
      ...(res.hasMore ? { nextCursor: String(nextOffset) } : {}),
    };
  };

  const getById = async (id: string): Promise<LogRecord | null> => {
    const rec = persistence ? await persistence.getById(id) : await reader.getById(id);
    if (!rec) {
      return null;
    }
    return recordMatchesScope(rec, scope) ? rec : null;
  };

  const getRelated = async (
    target: LogRecord,
    options?: { windowMs?: number; limit?: number },
  ): Promise<LogRecord[]> => {
    if (!recordMatchesScope(target, scope)) {
      return [];
    }
    const windowMs = options?.windowMs ?? 60_000;
    const limit = options?.limit ?? 1000;
    const keys = extractCorrelation(target);
    if (!keys.requestId && !keys.traceId && !keys.executionId && !keys.sessionId) {
      return [];
    }
    const res = await query(
      {
        from: target.timestamp - windowMs,
        to: target.timestamp + windowMs,
      },
      { limit, sortBy: "timestamp", sortOrder: "asc" },
    );
    return res.logs.filter((log) => {
      if (log.id === target.id) {
        return false;
      }
      const other = extractCorrelation(log);
      return Boolean(
        (keys.requestId && other.requestId === keys.requestId) ||
          (keys.traceId && other.traceId === keys.traceId) ||
          (keys.executionId && other.executionId === keys.executionId) ||
          (keys.sessionId && other.sessionId === keys.sessionId),
      );
    });
  };

  const search = async (text: string, options?: LogSearchOptions): Promise<LogSearchResult> => {
    const scopedFilters = applyScopeToQuery(options?.filters, scope);
    const res = persistence
      ? await persistence.search(text, { ...options, filters: scopedFilters })
      : await reader.search(text, { ...options, filters: scopedFilters });
    const filtered = res.logs.filter((r) => recordMatchesScope(r, scope));
    return {
      logs: filtered,
      total: filtered.length === res.logs.length ? res.total : filtered.length,
      hasMore: res.hasMore,
    };
  };

  const getStats = async (): Promise<LogStats> => {
    if (!scope.tenantId && !scope.projectId && !scope.enforceOrigin) {
      return reader.getStats();
    }
    const res = await query({}, { limit: 1000 });
    const timestamps = res.logs.map((r) => r.timestamp);
    return {
      persistence: {
        totalLogs: res.total,
        oldestTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : 0,
        newestTimestamp: timestamps.length > 0 ? Math.max(...timestamps) : 0,
        sizeBytes: 0,
      },
    };
  };

  const exportRecords = async (
    q?: LogQuery,
    options?: { maxRecords?: number },
  ): Promise<LogExportResult> => {
    const maxRecords = Math.max(1, Math.min(options?.maxRecords ?? 10_000, 50_000));
    const collected: LogRecord[] = [];
    let cursor: string | undefined;
    let truncated = false;

    while (collected.length < maxRecords) {
      const remaining = maxRecords - collected.length;
      const pageSize = Math.min(remaining, 500);
      const page = await queryCursor(q, { limit: pageSize, cursor });
      collected.push(...page.logs);
      if (!page.hasMore || !page.nextCursor) {
        break;
      }
      if (collected.length >= maxRecords) {
        truncated = true;
        break;
      }
      cursor = page.nextCursor;
    }

    if (collected.length > maxRecords) {
      collected.length = maxRecords;
      truncated = true;
    }

    return { logs: collected, truncated, limit: maxRecords };
  };

  const filterForSummarize = (logs: readonly LogRecord[]): LogRecord[] =>
    logs.filter((r) => recordMatchesScope(r, scope) && r.fields.origin !== "platform");

  return {
    query,
    queryCursor,
    getById,
    getRelated,
    search,
    getStats,
    exportRecords,
    filterForSummarize,
  };
}
