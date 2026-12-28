/**
 * @module @kb-labs/adapters-analytics-sqlite
 * SQLite analytics adapter for KB Labs platform.
 *
 * Uses better-sqlite3 with WAL mode for concurrent reads/writes from multiple processes.
 * Implements IAnalytics with SQL-native time-series aggregation:
 * - strftime() for groupBy (hour/day/week/month)
 * - json_extract() for breakdownBy (dot-notation paths)
 * - Dynamic SELECT for metrics filtering
 * - Full EventsQuery support via SQL WHERE clauses
 */

import Database from 'better-sqlite3';
import { dirname } from 'node:path';
import { resolveRuntimeStatePath } from '@kb-labs/sdk/adapters';
import { mkdirSync } from 'node:fs';
import { AdapterConfigError, AdapterUnavailableError } from '@kb-labs/sdk';
import type { ILogger } from '@kb-labs/sdk/adapters';
import type {
  IAnalytics,
  IDisposable,
  AnalyticsContext,
  AnalyticsEvent,
  EventsQuery,
  StatsQuery,
  EventsResponse,
  EventsStats,
  BufferStatus,
  DlqStatus,
  DailyStats,
  PlatformDataContext,
} from '@kb-labs/sdk/adapters';


// ─── DDL ──────────────────────────────────────────────────────────────────────

const CREATE_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,
  schema      TEXT NOT NULL DEFAULT 'kb.v1',
  type        TEXT NOT NULL,
  ts          TEXT NOT NULL,
  ingest_ts   TEXT,
  run_id      TEXT,
  product     TEXT,
  version     TEXT,
  actor_type  TEXT,
  actor_id    TEXT,
  actor_name  TEXT,
  ctx         TEXT,
  payload     TEXT
)
`;

const CREATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS events_ts_idx ON events (ts)`,
  `CREATE INDEX IF NOT EXISTS events_type_idx ON events (type)`,
  `CREATE INDEX IF NOT EXISTS events_product_idx ON events (product)`,
  `CREATE INDEX IF NOT EXISTS events_type_ts_idx ON events (type, ts)`,
];

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

// ─── groupBy mappings ─────────────────────────────────────────────────────────

const GROUP_BY_FORMAT: Record<string, string> = {
  hour: '%Y-%m-%dT%H:00',
  day: '%Y-%m-%d',
  week: '%Y-W%W',
  month: '%Y-%m',
};

// ─── dot-path to SQLite json_extract ─────────────────────────────────────────

const DOT_PATH_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/;
const METRIC_IDENTIFIER_RE = /^[A-Za-z0-9_]+$/;
const MAX_DOT_PATH_SEGMENTS = 8;
const MAX_DOT_PATH_SEGMENT_LENGTH = 64;

const ALLOWED_EVENT_COLUMNS = new Set([
  'id',
  'schema',
  'type',
  'ts',
  'ingest_ts',
  'run_id',
  'product',
  'version',
  'actor_type',
  'actor_id',
  'actor_name',
  'ctx',
  'payload',
]);

const ALLOWED_JSON_COLUMNS = new Set(['payload', 'ctx']);

function validateDotPath(dotPath: string, label: string): string[] {
  if (typeof dotPath !== 'string' || !DOT_PATH_RE.test(dotPath)) {
    throw new Error(`Invalid ${label}: ${String(dotPath)}`);
  }
  const parts = dotPath.split('.');
  if (parts.length > MAX_DOT_PATH_SEGMENTS) {
    throw new Error(`Invalid ${label}: exceeds ${MAX_DOT_PATH_SEGMENTS} segments`);
  }
  for (const part of parts) {
    if (part.length > MAX_DOT_PATH_SEGMENT_LENGTH) {
      throw new Error(`Invalid ${label}: segment exceeds ${MAX_DOT_PATH_SEGMENT_LENGTH} characters`);
    }
  }
  return parts;
}

function dotPathToSQL(path: string): { sql: string; params: string[] } {
  // "payload.model" → json_extract(payload, ?) with param '$.model'
  // "payload.nested.key" → json_extract(payload, ?) with param '$.nested.key'
  const parts = validateDotPath(path, 'breakdownBy path');
  const column = parts[0]!;
  const rest = parts.slice(1).join('.');
  if (!rest) {
    if (!ALLOWED_EVENT_COLUMNS.has(column)) {
      throw new Error(`Invalid breakdownBy column: ${column}`);
    }
    return { sql: column, params: [] };
  }
  if (!ALLOWED_JSON_COLUMNS.has(column)) {
    throw new Error(`Invalid breakdownBy JSON column: ${column}`);
  }
  return { sql: `json_extract(${column}, ?)`, params: [`$.${rest}`] };
}

// ─── metrics helpers ──────────────────────────────────────────────────────────

const KNOWN_METRICS: Record<string, string> = {
  usageCount: `SUM(CASE WHEN json_type(payload, '$.totalTokens') IN ('integer', 'real') THEN 1 ELSE 0 END) as usageCount`,
  totalTokens: `SUM(CAST(json_extract(payload, '$.totalTokens') AS REAL)) as totalTokens`,
  promptTokens: `SUM(CAST(json_extract(payload, '$.promptTokens') AS REAL)) as promptTokens`,
  completionTokens: `SUM(CAST(json_extract(payload, '$.completionTokens') AS REAL)) as completionTokens`,
  estimatedCost: `SUM(CAST(json_extract(payload, '$.estimatedCost') AS REAL)) as estimatedCost`,
  durationMs: `AVG(CAST(json_extract(payload, '$.durationMs') AS REAL)) as durationMs`,
  textLength: `SUM(CAST(json_extract(payload, '$.textLength') AS REAL)) as textLength`,
};

function buildMetricsSelect(metrics: string[]): { expressions: string[]; params: string[] } {
  const expressions: string[] = [];
  const params: string[] = [];
  for (const m of metrics) {
    const known = Object.prototype.hasOwnProperty.call(KNOWN_METRICS, m)
      ? KNOWN_METRICS[m]
      : undefined;
    if (known) {
      expressions.push(known);
      continue;
    }
    const parts = validateDotPath(m, 'metric identifier');
    if (parts.length !== 1 || !METRIC_IDENTIFIER_RE.test(m)) {
      throw new Error(`Invalid metric identifier: ${String(m)}`);
    }
    expressions.push(`SUM(CAST(json_extract(payload, ?) AS REAL)) as "${m}"`);
    params.push(`$.${m}`);
  }
  return { expressions, params };
}

function getDefaultMetrics(typeFilter?: string | string[]): string[] {
  const types = Array.isArray(typeFilter) ? typeFilter : typeFilter ? [typeFilter] : [];
  if (types.some((t) => t.startsWith('llm.'))) {
    return ['totalTokens', 'promptTokens', 'completionTokens', 'estimatedCost', 'durationMs'];
  }
  if (types.some((t) => t.startsWith('embeddings.'))) {
    return ['textLength', 'estimatedCost', 'durationMs'];
  }
  return ['durationMs'];
}

// ─── Options ──────────────────────────────────────────────────────────────────

export interface SQLiteAnalyticsOptions {
  /** Path to the SQLite database file. Default: `<KB_HOME>/state/<projectId>/analytics/analytics.sqlite` */
  dbPath?: string;
  /** Analytics context for event enrichment */
  context?: AnalyticsContext;
  /** Workspace context injected by core-runtime (provides cwd for relative path resolution) */
  workspace?: { cwd: string };
  /** Runtime context for platform-owned configured output paths. */
  platformData?: PlatformDataContext;
  /** Analytics context injected by core-runtime (for auto-enrichment) */
  analytics?: AnalyticsContext;
  /** Delete events older than this many days on startup and at least daily. Default: 90. */
  retentionDays?: number;
  logger?: ILogger;
}

// ─── Adapter ──────────────────────────────────────────────────────────────────

/**
 * SQLite-based analytics adapter.
 * Uses WAL mode — supports concurrent reads/writes from multiple processes.
 */
export class SQLiteAnalytics implements IAnalytics, IDisposable {

  private readonly dbPath: string;
  private context: AnalyticsContext;
  private db: Database.Database;
  private readonly insertEventStmt: Database.Statement;
  private retentionDays = 90;
  private retentionTimer?: ReturnType<typeof setInterval>;
  private readonly logger?: ILogger;

  constructor(options: SQLiteAnalyticsOptions = {}) {
    this.logger = options.logger;
    const cwd = options.workspace?.cwd ?? process.cwd();
    const rawPath = options.dbPath;
    // No explicit path: per-project runtime state lives outside the repository (ADR-0044).
    this.dbPath = rawPath === undefined
      ? resolveRuntimeStatePath(cwd, ['analytics', 'analytics.sqlite'])
      : rawPath;

    this.context = options.context ?? options.analytics ?? {
      source: { product: 'unknown', version: '0.0.0' },
      runId: `run-${Date.now()}`,
    };

    // Ensure directory exists
    mkdirSync(dirname(this.dbPath), { recursive: true });

    // Open database — better-sqlite3 is synchronous
    this.db = new Database(this.dbPath);

    try {
      // Set busy_timeout before switching journal_mode so concurrent openers wait instead of failing.
      this.db.pragma('busy_timeout = 5000');
      // WAL mode: multiple readers + one writer, no exclusive lock
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');

      // Setup schema
      this.db.exec(CREATE_EVENTS_TABLE);
      for (const idx of CREATE_INDEXES) {
        this.db.exec(idx);
      }
      this.retentionDays = options.retentionDays ?? 90;
      if (!Number.isInteger(this.retentionDays) || this.retentionDays < 1) {
        throw new AdapterConfigError(
          'platform.adapterOptions.analytics.retentionDays',
          'must be a positive integer',
          'kb config set --scope platform platform.adapterOptions.analytics.retentionDays 90',
        );
      }
      this.pruneExpiredEvents();
      this.insertEventStmt = this.db.prepare(`
        INSERT OR IGNORE INTO events
          (id, schema, type, ts, ingest_ts, run_id, product, version, actor_type, actor_id, actor_name, ctx, payload)
        VALUES
          (?, 'kb.v1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // better-sqlite3 can leave a connection unusable after a failed open.
      }
      if (isCorruptDatabaseError(error)) {
        const command = 'kb-create stop --platform-root "$PLATFORM_ROOT"';
        throw new AdapterUnavailableError(
          'analytics',
          'load-failed',
          `Analytics SQLite file is not a valid database: ${this.dbPath}`,
          error,
          {
            userMessage: `Analytics database ${this.dbPath} is not a valid SQLite database.`,
            hint: `Stop the host with \`${command}\`, restore a valid backup to this path, then run \`kb-create start --platform-root "$PLATFORM_ROOT"\`.`,
            action: { id: 'stop-host', label: 'Stop the host', command },
          },
        );
      }
      throw error;
    }

    this.retentionTimer = setInterval(() => {
      try {
        this.pruneExpiredEvents();
      } catch (error) {
        this.logger?.error('Analytics retention pruning failed', error instanceof Error ? error : new Error(String(error)), {
          adapter: 'analytics-sqlite',
          operation: 'retention-prune',
          retentionDays: this.retentionDays,
          dbPath: this.dbPath,
        });
      }
    }, RETENTION_INTERVAL_MS);
    this.retentionTimer.unref();

    // Platform shutdown closes this adapter after service teardown. The exit
    // listener remains a final cleanup path for one-shot runtimes; SIGINT/SIGTERM
    // are intentionally omitted so process signal handlers can finish flushing
    // analytics before closing the database.
    this._onExit = () => this.close();
    process.on('exit', this._onExit);
  }

  private _onExit: () => void;
  private _closed = false;

  private pruneExpiredEvents(): void {
    const cutoff = new Date(Date.now() - this.retentionDays * RETENTION_INTERVAL_MS).toISOString();
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff);
  }

  /** Checkpoint WAL and close the database connection cleanly. */
  close(): void {
    if (this._closed) {return;}
    this._closed = true;
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Checkpoint failed — still close the handle below
    } finally {
      try {
        this.db.close();
      } catch {
        // Already closed or corrupted — nothing we can do
      }
      process.removeListener('exit', this._onExit);
    }
  }

  /**
   * Implements IDisposable — delegates to close().
   *
   * close() already provides the complete, correct shutdown sequence:
   *   1. Idempotency guard (this._closed)
   *   2. WAL TRUNCATE checkpoint (flush frames → main DB file, empty WAL)
   *   3. Connection close (this.db.close(), even if checkpoint throws)
   *   4. Process exit listener deregistration
   *
   * PlatformContainer.shutdown() checks for close() first (container.ts line 830),
   * so the container will call close() on this adapter. dispose() is provided so
   * that isDisposable() returns true and this adapter is typed as IDisposable for
   * observability logging in service-bootstrap's onBeforeShutdown hook.
   */
  dispose(): void {
    this.close();
  }


  // ─── Write ────────────────────────────────────────────────────────────────

  async track(event: string, properties?: Record<string, unknown>): Promise<void> {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const now = new Date().toISOString();

    this.insertEventStmt.run(
      id,
      event,
      now,
      now,
      this.context.runId ?? null,
      this.context.source.product,
      this.context.source.version,
      this.context.actor?.type ?? null,
      this.context.actor?.id ?? null,
      this.context.actor?.name ?? null,
      this.context.ctx ? JSON.stringify(this.context.ctx) : null,
      properties ? JSON.stringify(properties) : null,
    );
  }

  async identify(userId: string, traits?: Record<string, unknown>): Promise<void> {
    await this.track('identity', { userId, ...traits });
  }

  async flush(): Promise<void> {
    // SQLite writes synchronously — nothing to flush
  }

  // ─── Source attribution ───────────────────────────────────────────────────

  getSource(): { product: string; version: string } | undefined {
    return this.context.source;
  }

  setSource(source: { product: string; version: string }): void {
    this.context = { ...this.context, source };
  }

  // ─── Read: Events ─────────────────────────────────────────────────────────

  async getEvents(query?: EventsQuery): Promise<EventsResponse> {
    const { where, params } = buildWhereClause(query);
    const limit = Math.min(validateNonNegativeInt(query?.limit, 'limit', 100), 10_000);
    const offset = validateNonNegativeInt(query?.offset, 'offset', 0);
    const whereClause = where ? ` WHERE ${where}` : '';

    const countRow = this.db.prepare(`SELECT COUNT(*) as total FROM events${whereClause}`).get(...params) as { total: number };
    const total = countRow.total;

    const rows = this.db.prepare(
      `SELECT * FROM events${whereClause} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`
    ).all(...params, limit, offset) as Record<string, unknown>[];

    const events: AnalyticsEvent[] = rows.map(rowToEvent);
    return { events, total, hasMore: offset + events.length < total };
  }

  // ─── Read: Stats ──────────────────────────────────────────────────────────

  async getStats(): Promise<EventsStats> {
    const totalRow = this.db.prepare(
      `SELECT COUNT(*) as total, MIN(ts) as minTs, MAX(ts) as maxTs FROM events`
    ).get() as { total: number; minTs: string; maxTs: string };

    const totalEvents = totalRow.total;
    const from = totalRow.minTs ?? new Date().toISOString();
    const to = totalRow.maxTs ?? new Date().toISOString();

    const byType: Record<string, number> = {};
    for (const r of this.db.prepare(`SELECT type, COUNT(*) as cnt FROM events GROUP BY type`).all() as { type: string; cnt: number }[]) {
      byType[r.type] = r.cnt;
    }

    const bySource: Record<string, number> = {};
    for (const r of this.db.prepare(
      `SELECT COALESCE(product, 'unknown') as product, COUNT(*) as cnt FROM events GROUP BY product`
    ).all() as { product: string; cnt: number }[]) {
      bySource[r.product] = r.cnt;
    }

    const byActor: Record<string, number> = {};
    for (const r of this.db.prepare(
      `SELECT COALESCE(actor_id, 'unknown') as actor, COUNT(*) as cnt FROM events GROUP BY actor`
    ).all() as { actor: string; cnt: number }[]) {
      byActor[r.actor] = r.cnt;
    }

    return { totalEvents, byType, bySource, byActor, timeRange: { from, to }, persistence: { kind: 'durable' } };
  }

  // ─── Read: Time-series ────────────────────────────────────────────────────

  async getDailyStats(query?: StatsQuery): Promise<DailyStats[]> {
    const groupBy = query?.groupBy ?? 'day';
    const fmtStr = Object.prototype.hasOwnProperty.call(GROUP_BY_FORMAT, groupBy)
      ? GROUP_BY_FORMAT[groupBy]!
      : '%Y-%m-%d';

    const breakdownBy = query?.breakdownBy;
    const breakdown = breakdownBy ? dotPathToSQL(breakdownBy) : null;

    const metricsFilter = query?.metrics ?? getDefaultMetrics(query?.type);
    const metricsSelect = buildMetricsSelect(metricsFilter);

    const { where, params } = buildWhereClause(query);
    const conditions = where ? [where] : [];
    if (query?.payloadRunId !== undefined) {
      conditions.push("json_extract(payload, '$.runId') = ?");
      params.push(query.payloadRunId);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const selectParts = [
      `strftime('${fmtStr}', ts) as date`,
      `COUNT(*) as count`,
      ...metricsSelect.expressions,
      ...(breakdown ? [`${breakdown.sql} as breakdown`] : []),
    ];

    const groupByParts = [`strftime('${fmtStr}', ts)`];
    if (breakdown) {groupByParts.push(breakdown.sql);}

    const sql = `
      SELECT ${selectParts.join(', ')}
      FROM events
      ${whereClause}
      GROUP BY ${groupByParts.join(', ')}
      ORDER BY strftime('${fmtStr}', ts) ASC${breakdown ? ', breakdown ASC NULLS LAST' : ''}
    `;

    const boundParams: unknown[] = [
      ...metricsSelect.params,
      ...(breakdown ? breakdown.params : []),
      ...params,
      ...(breakdown ? breakdown.params : []),
    ];

    const rows = this.db.prepare(sql).all(...boundParams) as Record<string, unknown>[];

    return rows.map((r): DailyStats => {
      const metrics: Record<string, number> = {};
      for (const m of metricsFilter) {
        const v = r[m];
        if (v !== null && v !== undefined) {
          metrics[m] = Number(v);
        }
      }

      const stat: DailyStats = {
        date: String(r['date']),
        count: Number(r['count']),
      };
      if (Object.keys(metrics).length > 0) {stat.metrics = metrics;}
      if (breakdown && r['breakdown'] !== null && r['breakdown'] !== undefined) {
        stat.breakdown = String(r['breakdown']);
      }
      return stat;
    });
  }

  // ─── Read: Buffer / DLQ ───────────────────────────────────────────────────

  async getBufferStatus(): Promise<BufferStatus | null> {
    const row = this.db.prepare(
      `SELECT COUNT(*) as segments, MIN(ts) as oldest, MAX(ts) as newest FROM events`
    ).get() as { segments: number; oldest: string | null; newest: string | null };

    return {
      segments: row.segments,
      totalSizeBytes: 0,
      oldestEventTs: row.oldest,
      newestEventTs: row.newest,
    };
  }

  async getDlqStatus(): Promise<DlqStatus | null> {
    return null;
  }
}

function isCorruptDatabaseError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {return false;}
  return error.code === 'SQLITE_NOTADB' || error.code === 'SQLITE_CORRUPT';
}

// ─── SQL helpers ──────────────────────────────────────────────────────────────

function buildWhereClause(query?: EventsQuery): { where: string; params: unknown[] } {
  if (!query) {return { where: '', params: [] };}

  const clauses: string[] = [];
  const params: unknown[] = [];

  if (query.type) {
    const types = Array.isArray(query.type) ? query.type : [query.type];
    if (types.length === 1) {
      clauses.push(`type = ?`);
      params.push(types[0]);
    } else {
      clauses.push(`type IN (${types.map(() => '?').join(', ')})`);
      params.push(...types);
    }
  }

  if (query.source) {
    clauses.push(`product = ?`);
    params.push(query.source);
  }

  if (query.actor) {
    clauses.push(`actor_id = ?`);
    params.push(query.actor);
  }

  if (query.from) {
    clauses.push(`ts >= ?`);
    params.push(query.from);
  }

  if (query.to) {
    clauses.push(`ts <= ?`);
    params.push(query.to);
  }

  return { where: clauses.join(' AND '), params };
}

function validateNonNegativeInt(value: number | undefined, name: string, fallback: number): number {
  if (value === undefined) { return fallback; }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative integer`);
  }
  return value;
}

function safeJsonParse(raw: unknown): unknown {
  if (!raw) { return undefined; }
  try {
    return JSON.parse(String(raw));
  } catch {
    return undefined;
  }
}

function rowToEvent(r: Record<string, unknown>): AnalyticsEvent {
  const parsedCtx = safeJsonParse(r['ctx']);
  return {
    id: String(r['id']),
    schema: 'kb.v1',
    type: String(r['type']),
    ts: String(r['ts']),
    ingestTs: String(r['ingest_ts'] ?? r['ts']),
    source: {
      product: String(r['product'] ?? ''),
      version: String(r['version'] ?? ''),
    },
    runId: String(r['run_id'] ?? ''),
    actor: r['actor_type']
      ? {
          type: r['actor_type'] as 'user' | 'agent' | 'ci',
          id: r['actor_id'] ? String(r['actor_id']) : undefined,
          name: r['actor_name'] ? String(r['actor_name']) : undefined,
        }
      : undefined,
    ctx: parsedCtx && typeof parsedCtx === 'object' && !Array.isArray(parsedCtx)
      ? (parsedCtx as Record<string, string | number | boolean | null>)
      : undefined,
    payload: safeJsonParse(r['payload']),
  };
}

export { manifest } from './manifest.js';

/**
 * Factory function required by core-runtime adapter discovery.
 */
export function createAdapter(options: SQLiteAnalyticsOptions = {}, deps: { logger?: ILogger } = {}): IAnalytics {
  return new SQLiteAnalytics({ ...options, logger: deps.logger });
}

export default createAdapter;
