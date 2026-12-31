/**
 * @module @kb-labs/core-platform/adapters/log-persistence
 * Persistent log storage adapter interface.
 *
 * Purpose:
 * - Long-term log storage (database, files, etc.)
 * - Cross-process log aggregation
 * - Advanced querying (search, filters, pagination)
 *
 * Not for:
 * - Real-time streaming (use ILogRingBuffer)
 * - Low-latency access to recent logs
 */

import type { LogLevel, LogOrigin, LogRecord, LogQuery } from "./logger.js";
import type { IDocumentDatabase, IDocumentTransaction, IndexSpec } from "./database.js";

/** Maximum time a normalized plugin failure waits for durable error-log persistence. */
export const LOG_PERSISTENCE_ERROR_FLUSH_TIMEOUT_MS = 1_000;

/**
 * Persistent log storage for historical queries.
 *
 * Design:
 * - Writes logs to database (SQLite, PostgreSQL, etc.)
 * - Supports batch writes with auto-flush
 * - Full-text search support
 * - Retention policy support (delete old logs)
 * - Pagination for large result sets
 *
 * @example
 * ```typescript
 * const persistence = await createPersistenceAdapter({
 *   database: platform.db,
 *   batchSize: 100,
 *   flushInterval: 5000,
 * });
 *
 * // Write logs
 * await persistence.write({ timestamp: Date.now(), level: 'info', message: 'Hello' });
 *
 * // Query logs
 * const result = await persistence.query(
 *   { level: 'error', startTime: Date.now() - 3600000 },
 *   { limit: 50, offset: 0 }
 * );
 *
 * // Search logs
 * const searchResults = await persistence.search('authentication failed');
 * ```
 */
export interface ILogPersistence {
  /**
   * Write log record to persistent storage.
   * Logs are buffered and flushed in batches.
   *
   * @param record - Log record to persist
   * @returns Promise that resolves when write is queued (not necessarily flushed)
   */
  write(record: LogRecord): Promise<void>;

  /**
   * Write multiple log records in batch.
   * More efficient than multiple write() calls.
   *
   * @param records - Array of log records
   * @returns Promise that resolves when all writes are queued
   */
  writeBatch(records: LogRecord[]): Promise<void>;

  /**
   * Query logs from persistent storage.
   *
   * @param query - Query parameters (time range, level, source)
   * @param options - Pagination and sorting options
   * @returns Promise with logs and pagination info
   *
   * @example
   * ```typescript
   * // Get last 50 error logs
   * const result = await persistence.query(
   *   { level: 'error' },
   *   { limit: 50, sortBy: 'timestamp', sortOrder: 'desc' }
   * );
   *
   * console.log(result.logs); // Array of 50 logs
   * console.log(result.total); // Total matching logs
   * console.log(result.hasMore); // true if more pages exist
   * ```
   */
  query(
    query: LogQuery,
    options?: {
      /** Maximum number of logs to return (default: 100) */
      limit?: number;
      /** Number of logs to skip (default: 0) */
      offset?: number;
      /** Sort by field (default: 'timestamp') */
      sortBy?: "timestamp" | "level";
      /** Sort order (default: 'desc') */
      sortOrder?: "asc" | "desc";
    },
  ): Promise<{
    /** Logs matching query */
    logs: LogRecord[];
    /** Total number of logs matching query (ignoring limit/offset) */
    total: number;
    /** True if more results are available (offset + logs.length < total) */
    hasMore: boolean;
  }>;

  /**
   * Get single log record by ID.
   *
   * @param id - Log record ID
   * @returns Promise with log record or null if not found
   */
  getById(id: string): Promise<LogRecord | null>;

  /**
   * Search logs by text query (full-text search).
   * Searches message field using database FTS capabilities.
   *
   * @param searchText - Search query (supports database-specific syntax)
   * @param options - Pagination options
   * @returns Promise with matching logs
   *
   * @example
   * ```typescript
   * // Simple search
   * const results = await persistence.search('authentication failed');
   *
   * // Advanced search (SQLite FTS5 syntax)
   * const results = await persistence.search('auth* AND (error OR warn)');
   * ```
   */
  search(
    searchText: string,
    options?: {
      /** Maximum number of logs to return (default: 100) */
      limit?: number;
      /** Number of logs to skip (default: 0) */
      offset?: number;
      /** Structured filters combined with the text match. */
      filters?: LogQuery;
    },
  ): Promise<{
    /** Logs matching search query */
    logs: LogRecord[];
    /** Total number of logs matching search */
    total: number;
    /** True if more results are available */
    hasMore: boolean;
  }>;

  /**
   * Delete logs older than specified timestamp.
   * Used for implementing retention policies.
   *
   * @param beforeTimestamp - Delete logs before this timestamp (milliseconds)
   * @returns Promise with number of deleted logs
   *
   * @example
   * ```typescript
   * // Delete logs older than 30 days
   * const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
   * const deleted = await persistence.deleteOlderThan(thirtyDaysAgo);
   * console.log(`Deleted ${deleted} old logs`);
   * ```
   */
  deleteOlderThan(beforeTimestamp: number): Promise<number>;

  /**
   * Get statistics about stored logs.
   *
   * @returns Promise with log storage statistics
   */
  getStats(): Promise<{
    /** Total number of logs in storage */
    totalLogs: number;
    /** Timestamp of oldest log (0 if empty) */
    oldestTimestamp: number;
    /** Timestamp of newest log (0 if empty) */
    newestTimestamp: number;
    /** Storage size in bytes */
    sizeBytes: number;
  }>;

  /**
   * Delete logs matching specific levels older than specified timestamp.
   * Allows per-level retention policies (e.g., keep errors longer than debug).
   *
   * @param levels - Log levels to delete (e.g., ['debug', 'trace'])
   * @param beforeTimestamp - Delete logs before this timestamp (milliseconds)
   * @returns Promise with number of deleted logs
   */
  deleteByLevelOlderThan?(
    levels: string[],
    beforeTimestamp: number,
  ): Promise<number>;

  /**
   * Append a single record directly to durable storage without buffering.
   * When `tx` is supplied, the write participates in the caller's transaction.
   */
  append?(
    record: LogRecord,
    options?: { tx?: IDocumentTransaction },
  ): Promise<void>;

  /**
   * Execute a single bounded retention cleanup cycle and return the number
   * of deleted records.
   */
  runRetentionOnce?(now?: number): Promise<number>;

  /**
   * Cursor-paginated query ordered deterministically by `(timestamp DESC, logId DESC)`.
   */
  queryCursor?(
    query: LogQuery,
    options?: { limit?: number; cursor?: string },
  ): Promise<{ logs: LogRecord[]; nextCursor?: string; hasMore: boolean }>;

  /**
   * Close persistence adapter and flush pending writes.
   * Should be called during application shutdown.
   *
   * @returns Promise that resolves when all pending writes are flushed
   */
  close?(): Promise<void>;

  /**
   * Explicitly flush all buffered records to durable storage.
   */
  flush?(): Promise<void>;

  /**
   * Atomically commit a batch of externally attributed log records with
   * length-prefixed idempotency deduplication `(tenantId, nodeId, clientEventId)`
   * and monotonic server `commitSeq` assignment.
   */
  ingestCommittedBatch?(
    items: readonly CommittedLogIngestItem[],
  ): Promise<CommittedLogIngestResult>;

  /**
   * Return records committed strictly after `afterCommitSeq` in ascending `commitSeq` order.
   */
  queryAfterSeq?(
    afterCommitSeq: number,
    filters?: LogQuery,
    limit?: number,
  ): Promise<LogRecord[]>;

  /**
   * Return the highest assigned server `commitSeq` (0 when no logs have been committed yet).
   */
  getLatestCommitSeq?(): Promise<number>;
}

export interface CommittedLogIngestItem {
  /** Pre-assigned canonical ULID log record. */
  record: LogRecord;
  /** Tenant owning the authenticated source node. */
  tenantId: string;
  /** Authenticated execution node ID (`hostId`). */
  nodeId: string;
  /** Client-generated idempotency event ID unique within `(tenantId, nodeId)`. */
  clientEventId: string;
  /** SHA-256 fingerprint of canonical pre-server-timestamp record payload. */
  payloadFingerprint: string;
}

export interface CommittedLogIngestResult {
  /** Newly persisted records enriched with `_commitSeq` in `fields`. */
  accepted: LogRecord[];
  /** Client event IDs already persisted with matching payload fingerprint. */
  duplicates: string[];
  /** Client event IDs already persisted with a different payload fingerprint. */
  conflicts: string[];
}

/**
 * Internal server-side interface for durable log ingestion.
 */
export interface ILogIngestor {
  ingestCommittedBatch(
    items: readonly CommittedLogIngestItem[],
  ): Promise<CommittedLogIngestResult>;
}

/** Match criteria for a declarative retention rule (all specified fields must match). */
export interface LogRetentionRuleMatch {
  level?: readonly LogLevel[];
  /** Exact event name or trailing `*` prefix pattern (e.g. `rbac.*`). */
  event?: readonly string[];
  source?: readonly string[];
  origin?: readonly LogOrigin[];
  /** HTTP request classification (`fields["http.request_kind"]`). */
  requestKind?: readonly ("business" | "probe" | "polling")[];
}

/** Declarative per-record retention policy resolved at write time (first match wins). */
export interface LogRetentionRule {
  match: LogRetentionRuleMatch;
  /** Retention duration in ms. 0 expires immediately; negative or Infinity keeps indefinitely. */
  maxAgeMs: number;
  /** When true, write() flushes immediately instead of waiting for batch/interval. */
  immediateFlush?: boolean;
}

/**
 * Log retention policy configuration.
 * Controls automatic cleanup of old logs and database size limits.
 *
 * Defaults are applied when retention is omitted — logs are never unbounded.
 */
export interface LogRetentionPolicy {
  /** Ordered retention rules evaluated first-match-wins at write time to compute `expiresAt`. */
  rules?: readonly LogRetentionRule[];

  /**
   * Enable the background retention cleanup timer on this instance.
   * Set to false on secondary runtimes sharing a single database.
   * @default true
   */
  enableCleanup?: boolean;

  /** Max age for fatal records. @default 2592000000 (30 days) */
  maxAgeFatal?: number;

  /** Max age for error records. @default 1209600000 (14 days) */
  maxAgeError?: number;

  /** Max age for warning records. @default 604800000 (7 days) */
  maxAgeWarn?: number;

  /**
   * Max age for debug/trace logs in milliseconds.
   * Set to 0 to disable debug/trace persistence entirely.
   * @default 1800000 (30 minutes)
   */
  maxAgeDebug?: number;

  /**
   * Max age for info logs in milliseconds.
   * @default 259200000 (72 hours)
   */
  maxAgeInfo?: number;

  /**
   * Max age for node lifecycle info logs in milliseconds.
   * @default 604800000 (7 days)
   */
  maxAgeLifecycle?: number;

  /**
   * How often to run retention cleanup in milliseconds.
   * @default 300000 (5 minutes)
   */
  cleanupIntervalMs?: number;
}

/**
 * Configuration for log persistence adapter.
 */
export interface LogPersistenceConfig {
  /**
   * Document database backing log storage. The persistence layer writes log
   * entries as documents into a `logs` collection — same abstraction that
   * the rest of the platform uses for any structured data.
   */
  documentDatabase: IDocumentDatabase;

  /**
   * Whether this adapter instance owns periodic retention cleanup.
   * Set to `false` in child `kb-project-runtime` and CLI processes sharing a DB.
   * @default true (unless `KB_LOG_RETENTION_OWNER=false`)
   */
  retentionOwner?: boolean;

  /**
   * Collection name for logs.
   * @default 'logs'
   */
  collection?: string;

  /**
   * Batch size for bulk writes.
   * Logs are buffered and written in batches for performance.
   * @default 100
   */
  batchSize?: number;

  /**
   * Flush interval in milliseconds.
   * Pending logs are flushed at this interval even if batch is not full.
   * @default 5000 (5 seconds)
   */
  flushInterval?: number;

  /**
   * Retention policy for automatic log cleanup.
   * Defaults are applied to prevent unbounded database growth.
   */
  retention?: LogRetentionPolicy;
}

const RETENTION_DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MINUTE_MS = 60 * 1000;

export const DEFAULT_LOG_RETENTION_POLICY: Required<
  Pick<
    LogRetentionPolicy,
    | "maxAgeFatal"
    | "maxAgeError"
    | "maxAgeWarn"
    | "maxAgeDebug"
    | "maxAgeInfo"
    | "cleanupIntervalMs"
  >
> = {
  maxAgeFatal: 30 * RETENTION_DAY_MS,
  maxAgeError: 14 * RETENTION_DAY_MS,
  maxAgeWarn: 7 * RETENTION_DAY_MS,
  maxAgeDebug: 30 * RETENTION_MINUTE_MS,
  maxAgeInfo: 30 * RETENTION_MINUTE_MS,
  cleanupIntervalMs: 5 * RETENTION_MINUTE_MS,
};

export const DEFAULT_HIGH_RETENTION_EVENT_PATTERNS = [
  "auth.*",
  "rbac.*",
  "owner.*",
  "plugin.*",
  "mcp.*",
  "workflow.*",
  "automation.*",
  "user.*",
] as const;

export const DEFAULT_HIGH_RETENTION_MAX_AGE_MS = 90 * RETENTION_DAY_MS;

export interface ResolvedLogRetention {
  maxAgeMs: number;
  immediateFlush: boolean;
}

export interface LogRetentionCandidate {
  level: LogLevel;
  source: string;
  fields: Record<string, unknown>;
}

export function buildDefaultLogRetentionRules(
  retention: Partial<LogRetentionPolicy> = {},
): readonly LogRetentionRule[] {
  const merged = { ...DEFAULT_LOG_RETENTION_POLICY, ...retention };
  return [
    {
      match: { event: DEFAULT_HIGH_RETENTION_EVENT_PATTERNS },
      maxAgeMs: DEFAULT_HIGH_RETENTION_MAX_AGE_MS,
      immediateFlush: true,
    },
    {
      match: { level: ["debug", "trace"], requestKind: ["probe", "polling"] },
      maxAgeMs: 0,
    },
    { match: { level: ["fatal"] }, maxAgeMs: merged.maxAgeFatal, immediateFlush: true },
    { match: { level: ["error"] }, maxAgeMs: merged.maxAgeError, immediateFlush: true },
    { match: { level: ["warn"] }, maxAgeMs: merged.maxAgeWarn },
    { match: { level: ["info"] }, maxAgeMs: merged.maxAgeInfo },
    { match: { level: ["debug", "trace"] }, maxAgeMs: merged.maxAgeDebug },
  ];
}

function matchesRetentionEventPattern(value: string, pattern: string): boolean {
  if (pattern.endsWith("*")) {
    return value.startsWith(pattern.slice(0, -1));
  }
  return value === pattern;
}

export function matchesLogRetentionRule(
  record: LogRetentionCandidate,
  rule: LogRetentionRule,
): boolean {
  const { match } = rule;
  if (match.level && match.level.length > 0 && !match.level.includes(record.level)) {
    return false;
  }
  if (match.source && match.source.length > 0 && !match.source.includes(record.source)) {
    return false;
  }
  if (match.origin && match.origin.length > 0) {
    const recOrigin = record.fields.origin as LogOrigin | undefined;
    if (!recOrigin || !match.origin.includes(recOrigin)) {
      return false;
    }
  }
  if (match.event && match.event.length > 0) {
    const recEvent = typeof record.fields.event === "string" ? record.fields.event : "";
    if (!recEvent || !match.event.some((pat) => matchesRetentionEventPattern(recEvent, pat))) {
      return false;
    }
  }
  if (match.requestKind && match.requestKind.length > 0) {
    const recKind = record.fields["http.request_kind"];
    if (
      typeof recKind !== "string" ||
      !match.requestKind.includes(recKind as "business" | "probe" | "polling")
    ) {
      return false;
    }
  }
  return true;
}

function legacyMaxAgeForLogLevel(
  level: LogLevel,
  retention: typeof DEFAULT_LOG_RETENTION_POLICY,
): number {
  switch (level) {
    case "fatal":
      return retention.maxAgeFatal;
    case "error":
      return retention.maxAgeError;
    case "warn":
      return retention.maxAgeWarn;
    case "info":
      return retention.maxAgeInfo;
    default:
      return retention.maxAgeDebug;
  }
}

export function resolveLogRetention(
  record: LogRetentionCandidate,
  policy?: LogRetentionPolicy,
): ResolvedLogRetention {
  const fallback = { ...DEFAULT_LOG_RETENTION_POLICY, ...policy };
  const rules =
    policy?.rules && policy.rules.length > 0
      ? policy.rules
      : buildDefaultLogRetentionRules(policy);
  for (const rule of rules) {
    if (matchesLogRetentionRule(record, rule)) {
      return {
        maxAgeMs: rule.maxAgeMs,
        immediateFlush: Boolean(rule.immediateFlush),
      };
    }
  }
  return {
    maxAgeMs: legacyMaxAgeForLogLevel(record.level, fallback),
    immediateFlush: record.level === "error" || record.level === "fatal",
  };
}

export function computeLogExpiresAt(timestamp: number, maxAgeMs: number): number | undefined {
  if (maxAgeMs < 0 || !Number.isFinite(maxAgeMs)) {
    return undefined;
  }
  if (maxAgeMs === 0) {
    return timestamp;
  }
  return timestamp + maxAgeMs;
}

/**
 * Canonical conservative index set for the unified `logs` collection (26 indexes).
 * Shared by every `logs` schema owner (`DocumentLogPersistence`, `PlatformAuditStore`,
 * `SecurityAuditStore`) so index definitions never drift or resurrect obsolete indexes.
 */
export const LOG_COLLECTION_INDEXES: readonly IndexSpec[] = [
  // Identity & retention (4)
  { path: "logId", unique: true },
  { path: "dedupKey", unique: true, sparse: true },
  { path: "commitSeq" },
  { path: "expiresAt" },
  // Timeline (4)
  { path: ["timestamp", "logId"] },
  { path: ["level", "timestamp"] },
  { path: "source" },
  { path: "fields.reasonCode" },
  // Tenant & audit (5)
  { path: ["fields.tenantId", "timestamp", "logId"] },
  { path: ["fields.tenantId", "fields.projectId", "timestamp", "logId"] },
  { path: ["fields.tenantId", "fields.actorId", "timestamp"] },
  { path: ["fields.tenantId", "fields.event", "timestamp"] },
  { path: ["fields.origin", "timestamp"] },
  // Project & streaming (3)
  { path: ["fields.projectId", "commitSeq"] },
  { path: ["fields.nodeId", "commitSeq"] },
  { path: ["fields.projectId", "timestamp"] },
  // Correlation (6)
  { path: "fields.pluginId" },
  { path: "fields.executionId" },
  { path: "fields.runId" },
  { path: "fields.correlationId" },
  { path: "fields.requestId" },
  { path: "fields.traceId" },
  // Unscoped audit (4)
  { path: "fields.actorId" },
  { path: "fields.targetId" },
  { path: "fields.event" },
  { path: "fields.outcome" },
];

/**
 * Redundant ordinary single-field indexes previously created on `logs` (16 indexes).
 * Passed explicitly via `obsoleteIndexes` so backends safely drop only exact matches.
 */
export const LOG_COLLECTION_OBSOLETE_INDEXES: readonly IndexSpec[] = [
  { path: "timestamp" },
  { path: "level" },
  { path: "fields.logKind" },
  { path: "fields.applicationId" },
  { path: "fields.serviceId" },
  { path: "fields.instanceId" },
  { path: "fields.layer" },
  { path: "fields.tenantId" },
  { path: "fields.projectId" },
  { path: "fields.nodeId" },
  { path: "fields.component" },
  { path: "fields.operation" },
  { path: "fields.actorType" },
  { path: "fields.actorLabel" },
  { path: "fields.origin" },
  { path: "fields.targetType" },
];
