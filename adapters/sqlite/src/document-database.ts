/**
 * @module @kb-labs/adapters-sqlite/document-database
 *
 * SQLite implementation of `IDocumentDatabase` backed by `better-sqlite3`.
 *
 * Storage layout:
 * - One table per collection, named `doc_<collection>`, with columns
 *   `(id TEXT PK, data TEXT, created_at INT, updated_at INT, expires_at INT NULL)`.
 *   `data` holds the JSON-encoded document body (without system fields).
 * - Indexes are emitted as `CREATE INDEX ... ON doc_<coll>(json_extract(data, '$.path'))`.
 * - TTL is materialised as `expires_at` (computed on insert/update from
 *   `doc[ttlPath] + ttlMs`); reads filter the column out, and a periodic
 *   sweeper physically deletes expired rows.
 *
 * Per-process, single connection (better-sqlite3 is synchronous). Async
 * methods are stable wrappers — the I/O itself does not yield to the loop.
 *
 * What is intentionally NOT here:
 * - Schema migrations. `ensureCollection` is additive-only — removing an
 *   index from the declaration does not drop it on disk.
 * - Cross-driver query language. Filters and updates accept only the
 *   operators defined in `IDocumentDatabase` — that's what makes the
 *   abstraction portable.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { acquireHandle, type SharedHandle } from './shared-handle.js';
import type { AdapterAccountingCapabilities } from '@kb-labs/sdk/adapters';
import {
  getDocumentAccountingCapabilities,
  isExemptDocumentCollection,
  utf8ByteLength,
  type QuotaBeforeCommitHook,
  type QuotaOnBytesFreedHook,
} from './quota-enforcer.js';
import type {
  IDocumentDatabase,
  IDocumentTransaction,
  BaseDocument,
  DocumentFilter,
  DocumentUpdate,
  FilterOperators,
  FindOptions,
  ProjectOpts,
  SignalOpts,
  EnsureCollectionOpts,
  IndexSpec,
  BulkOp,
  BulkResult,
} from '@kb-labs/sdk';
import { validateObsoleteIndexes, type PlatformDataContext } from '@kb-labs/sdk/adapters';

interface CollectionMeta {
  /** Path inside the doc whose value (plus ttlMs) becomes `expires_at`. */
  ttlPath?: string;
  /** Milliseconds added to the path value to compute `expires_at`. */
  ttlMs?: number;
}

const META_TABLE = '_kb_collections';
const SQL_CHUNK_SIZE = 500;

const validateNonNegativeInt = (value: number | undefined, name: string): number | undefined => {
  if (value === undefined) { return undefined; }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  return value;
};

const safeIdent = (name: string): string => {
  // Collections / paths reach SQL via interpolation in DDL; reject anything
  // that isn't a clean identifier. Plugin namespacing happens above us.
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`);
  }
  return name;
};

const tableFor = (collection: string): string => `doc_${safeIdent(collection)}`;

/**
 * Compute `json_extract(data, '$.<path>')`. Path is a dotted identifier
 * (no quoting needed for our scope — paths are limited to `[a-zA-Z0-9_.]`).
 */
const jsonExtract = (path: string): string => {
  for (const part of path.split('.')) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(part)) {
      throw new Error(`Invalid path segment in '${path}'`);
    }
  }
  return `json_extract(data, '$.${path}')`;
};

const now = (): number => Date.now();

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
};

interface CompiledFilter {
  where: string;
  params: unknown[];
}

const compileFilter = <T>(filter: DocumentFilter<T>): CompiledFilter => {
  const clauses: string[] = [];
  const params: unknown[] = [];

  for (const [key, value] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      const arr = value as Array<DocumentFilter<T>>;
      if (!Array.isArray(arr) || arr.length === 0) {continue;}
      const parts: string[] = [];
      for (const sub of arr) {
        const compiled = compileFilter<T>(sub);
        if (compiled.where) {
          parts.push(`(${compiled.where})`);
          params.push(...compiled.params);
        }
      }
      if (parts.length > 0) {
        const joiner = key === '$and' ? ' AND ' : ' OR ';
        clauses.push(`(${parts.join(joiner)})`);
      }
      continue;
    }

    const field = key === 'id'
      ? 'id'
      : key === 'createdAt'
        ? 'created_at'
        : key === 'updatedAt'
          ? 'updated_at'
          : jsonExtract(key);

    if (value === null || value === undefined) {
      clauses.push(`${field} IS NULL`);
      continue;
    }

    if (typeof value === 'object' && !Array.isArray(value)) {
      const ops = value as FilterOperators<unknown>;
      const hasOperator = Object.keys(ops).some((k) => k.startsWith('$'));
      if (hasOperator) {
        appendOperatorClauses(clauses, params, field, ops);
        continue;
      }
    }

    // Scalar / array shorthand → equality
    clauses.push(`${field} = ?`);
    params.push(toSqlScalar(value));
  }

  return { where: clauses.join(' AND '), params };
};

const appendOperatorClauses = (
  clauses: string[],
  params: unknown[],
  field: string,
  ops: FilterOperators<unknown>,
): void => {
  if ('$eq' in ops) {
    if (ops.$eq === null) {
      clauses.push(`${field} IS NULL`);
    } else {
      clauses.push(`${field} = ?`);
      params.push(toSqlScalar(ops.$eq));
    }
  }
  if ('$ne' in ops) {
    if (ops.$ne === null) {
      clauses.push(`${field} IS NOT NULL`);
    } else {
      clauses.push(`(${field} != ? OR ${field} IS NULL)`);
      params.push(toSqlScalar(ops.$ne));
    }
  }
  if ('$gt' in ops) { clauses.push(`${field} > ?`); params.push(toSqlScalar(ops.$gt)); }
  if ('$gte' in ops) { clauses.push(`${field} >= ?`); params.push(toSqlScalar(ops.$gte)); }
  if ('$lt' in ops) { clauses.push(`${field} < ?`); params.push(toSqlScalar(ops.$lt)); }
  if ('$lte' in ops) { clauses.push(`${field} <= ?`); params.push(toSqlScalar(ops.$lte)); }

  if ('$in' in ops && Array.isArray(ops.$in)) {
    if (ops.$in.length === 0) {
      clauses.push('0');
    } else {
      const parts: string[] = [];
      for (let i = 0; i < ops.$in.length; i += SQL_CHUNK_SIZE) {
        const chunk = ops.$in.slice(i, i + SQL_CHUNK_SIZE);
        parts.push(`${field} IN (${chunk.map(() => '?').join(',')})`);
        params.push(...chunk.map(toSqlScalar));
      }
      clauses.push(parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`);
    }
  }
  if ('$nin' in ops && Array.isArray(ops.$nin)) {
    if (ops.$nin.length === 0) {
      clauses.push('1');
    } else {
      const parts: string[] = [];
      for (let i = 0; i < ops.$nin.length; i += SQL_CHUNK_SIZE) {
        const chunk = ops.$nin.slice(i, i + SQL_CHUNK_SIZE);
        parts.push(`${field} NOT IN (${chunk.map(() => '?').join(',')})`);
        params.push(...chunk.map(toSqlScalar));
      }
      clauses.push(`((${parts.join(' AND ')}) OR ${field} IS NULL)`);
    }
  }
  if ('$exists' in ops) {
    clauses.push(ops.$exists ? `${field} IS NOT NULL` : `${field} IS NULL`);
  }
  if ('$startsWith' in ops && typeof ops.$startsWith === 'string') {
    clauses.push(`${field} LIKE ? ESCAPE '\\'`);
    params.push(`${likeEscape(ops.$startsWith)}%`);
  }
  if ('$contains' in ops && typeof ops.$contains === 'string') {
    clauses.push(`${field} LIKE ? ESCAPE '\\'`);
    params.push(`%${likeEscape(ops.$contains)}%`);
  }
  if ('$endsWith' in ops && typeof ops.$endsWith === 'string') {
    clauses.push(`${field} LIKE ? ESCAPE '\\'`);
    params.push(`%${likeEscape(ops.$endsWith)}`);
  }
};

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

const toSqlScalar = (v: unknown): unknown => {
  if (typeof v === 'boolean') {return v ? 1 : 0;}
  if (v instanceof Date) {return v.getTime();}
  return v as unknown;
};

const decodeRow = <T extends BaseDocument>(
  row: { id: string; data: string; created_at: number; updated_at: number },
): T => {
  const body = row.data ? JSON.parse(row.data) : {};
  return {
    ...body,
    id: row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as T;
};

const applyProjection = <T, P>(
  doc: T,
  projection?: ProjectOpts<T, P>['project'],
): P => {
  if (!projection) {return doc as unknown as P;}
  const keys = Object.keys(projection);
  const firstKey = keys[0];
  if (firstKey === undefined) {return doc as unknown as P;}
  const include = (projection as Record<string, 0 | 1>)[firstKey] === 1;
  const out: Record<string, unknown> = {};
  const docRec = doc as unknown as Record<string, unknown>;
  if (include) {
    for (const k of keys) {out[k] = docRec[k];}
    // System fields always included.
    out.id = docRec.id;
    out.createdAt = docRec.createdAt;
    out.updatedAt = docRec.updatedAt;
  } else {
    for (const k of Object.keys(docRec)) {
      if (!keys.includes(k)) {out[k] = docRec[k];}
    }
  }
  return out as unknown as P;
};

const applyUpdate = <T extends BaseDocument>(
  current: T,
  update: DocumentUpdate<T>,
): T => {
  // Strip system fields from the working body; reattach at the end.
  const { id: _id, createdAt: _c, updatedAt: _u, ...body } = current;
  const next = { ...body } as Record<string, unknown>;

  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      next[k] = v;
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      delete next[k];
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      const existing = next[k];
      if (existing === undefined || existing === null) {
        next[k] = delta;
      } else if (typeof existing === 'number') {
        next[k] = existing + (delta as number);
      } else {
        throw new Error(`$inc requires a numeric field at '${k}', got ${typeof existing}`);
      }
    }
  }

  return {
    ...(next as Record<string, unknown>),
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: current.updatedAt,
  } as T;
};

const liveFilter = (ttlActive: boolean): string =>
  ttlActive ? '(expires_at IS NULL OR expires_at > ?)' : '1=1';

const liveParams = (ttlActive: boolean): unknown[] => (ttlActive ? [now()] : []);

// ────────────────────────────────────────────────────────────────────────────
// Configuration
// ────────────────────────────────────────────────────────────────────────────

export interface SqliteDocumentConfig {
  /** File path. `:memory:` for ephemeral in-process databases (testing). */
  filename: string;
  /** Runtime's platform data context resolves manifest-declared paths. */
  platformData?: PlatformDataContext;
  /** Open in readonly mode (default false). */
  readonly?: boolean;
  /** Enable WAL journaling (default true). */
  wal?: boolean;
  /** TTL sweeper interval in ms (default 30_000). Set to 0 to disable. */
  ttlSweepIntervalMs?: number;
  /** Optional synchronous pre-commit capacity enforcer invoked inside BEGIN IMMEDIATE. */
  beforeCommit?: QuotaBeforeCommitHook;
  /** Optional hook invoked inside the TTL sweeper tx with exact freed bytes per collection. */
  onBytesFreed?: QuotaOnBytesFreedHook;
}

// ────────────────────────────────────────────────────────────────────────────
// Implementation
// ────────────────────────────────────────────────────────────────────────────

export class SqliteDocumentDatabase implements IDocumentDatabase {
  private readonly db: Database.Database;
  private readonly handle: SharedHandle;
  private readonly meta = new Map<string, CollectionMeta>();
  private readonly beforeCommit?: QuotaBeforeCommitHook;
  private readonly onBytesFreed?: QuotaOnBytesFreedHook;

  private runWithTxLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.handle.runWithTxLock(fn);
  }
  private sweepHandle: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(config: SqliteDocumentConfig) {
    this.handle = acquireHandle({
      filename: config.filename,
      readonly: config.readonly,
      wal: config.wal,
    });
    this.db = this.handle.handle;
    this.beforeCommit = config.beforeCommit;
    this.onBytesFreed = config.onBytesFreed;

    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
        name TEXT PRIMARY KEY,
        ttl_path TEXT,
        ttl_ms INTEGER
      ) STRICT`,
    );

    // Restore in-memory meta from disk.
    const rows = this.db.prepare(`SELECT name, ttl_path, ttl_ms FROM ${META_TABLE}`).all() as Array<{
      name: string;
      ttl_path: string | null;
      ttl_ms: number | null;
    }>;
    for (const row of rows) {
      this.meta.set(row.name, {
        ttlPath: row.ttl_path ?? undefined,
        ttlMs: row.ttl_ms ?? undefined,
      });
    }

    const interval = config.ttlSweepIntervalMs ?? 30_000;
    if (interval > 0) {
      this.sweepHandle = setInterval(() => this.sweepTTL(), interval).unref();
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Schema
  // ──────────────────────────────────────────────────────────────────────────

  async ensureCollection(name: string, opts?: EnsureCollectionOpts): Promise<void> {
    // Serialize DDL + metadata updates so they cannot run inside (and be
    // rolled back with) an unrelated open transaction.
    return this.runWithTxLock(() => this.applyEnsureCollection(name, opts));
  }

  private async applyEnsureCollection(name: string, opts?: EnsureCollectionOpts): Promise<void> {
    this.checkOpen();
    validateObsoleteIndexes(opts?.indexes, opts?.obsoleteIndexes);
    const table = tableFor(name);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      ) STRICT`,
    );

    const existingMeta = this.meta.get(name);
    let ttlPath: string | undefined = existingMeta?.ttlPath;
    let ttlMs: number | undefined = existingMeta?.ttlMs;

    for (const idx of opts?.indexes ?? []) {
      this.applyIndex(name, idx);
      if (idx.ttl !== undefined) {
        if (Array.isArray(idx.path)) {
          throw new Error('TTL indexes do not support composite paths');
        }
        ttlPath = idx.path;
        ttlMs = idx.ttl;
      }
    }

    if (ttlPath !== undefined) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_expires ON ${table}(expires_at)`);
    }

    if (opts?.obsoleteIndexes && opts.obsoleteIndexes.length > 0) {
      for (const obs of opts.obsoleteIndexes) {
        this.pruneOrdinaryIndex(name, obs);
      }
    }

    this.db
      .prepare(
        `INSERT INTO ${META_TABLE}(name, ttl_path, ttl_ms) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET ttl_path = excluded.ttl_path, ttl_ms = excluded.ttl_ms`,
      )
      .run(name, ttlPath ?? null, ttlMs ?? null);

    this.meta.set(name, { ttlPath, ttlMs });
  }

  private pruneOrdinaryIndex(collection: string, idx: IndexSpec): void {
    const table = tableFor(collection);
    const paths = Array.isArray(idx.path) ? idx.path : [idx.path];
    const cols = paths.map(jsonExtract).join(', ');
    const nameSuffix = paths.map((p) => p.replace(/\./g, '_')).join('__');
    const indexName = `idx_${table}__${nameSuffix}`;
    const row = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ? AND tbl_name = ?`)
      .get(indexName, table) as { sql?: string | null } | undefined;
    if (!row?.sql) {
      return;
    }
    const normalizeSql = (sql: string) =>
      sql
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^create\s+index\s+(\S+)\s+on\s+/i, 'CREATE INDEX $1 ON ');
    const expectedSql = normalizeSql(`CREATE INDEX ${indexName} ON ${table}(${cols})`);
    if (normalizeSql(row.sql) !== expectedSql) {
      return;
    }
    this.db.exec(`DROP INDEX IF EXISTS ${indexName}`);
  }

  private applyIndex(collection: string, idx: IndexSpec): void {
    const table = tableFor(collection);
    const paths = Array.isArray(idx.path) ? idx.path : [idx.path];
    const cols = paths.map(jsonExtract).join(', ');
    const nameSuffix = paths.map((p) => p.replace(/\./g, '_')).join('__');
    const unique = idx.unique ? 'UNIQUE' : '';
    const indexName = `idx_${table}__${nameSuffix}${idx.unique ? '__u' : ''}`;
    const where = idx.sparse
      ? `WHERE ${paths.map(jsonExtract).map((c) => `${c} IS NOT NULL`).join(' AND ')}`
      : '';
    this.db.exec(`CREATE ${unique} INDEX IF NOT EXISTS ${indexName} ON ${table}(${cols}) ${where}`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Reads
  // ──────────────────────────────────────────────────────────────────────────

  async find<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: FindOptions & ProjectOpts<T, P> & SignalOpts,
  ): Promise<P[]> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const meta = this.meta.get(collection);
      const ttlActive = meta?.ttlPath !== undefined;
      const compiled = compileFilter<T>(filter);

      const limit = validateNonNegativeInt(options?.limit, 'limit');
      const skip = validateNonNegativeInt(options?.skip, 'skip');
      const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
      const sortClause = compileSort(options?.sort);
      const limitClause =
        limit !== undefined
          ? 'LIMIT ?'
          : skip !== undefined
            ? 'LIMIT -1'
            : '';
      const offsetClause = skip !== undefined ? 'OFFSET ?' : '';
      const paginationParams: unknown[] = [];
      if (limit !== undefined) { paginationParams.push(limit); }
      if (skip !== undefined) { paginationParams.push(skip); }

      const sql = `SELECT id, data, created_at, updated_at FROM ${tableFor(collection)}
                   WHERE ${where || '1=1'}
                   ${sortClause} ${limitClause} ${offsetClause}`;

      const rows = this.db
        .prepare(sql)
        .all(...compiled.params, ...liveParams(ttlActive), ...paginationParams) as Array<{
        id: string;
        data: string;
        created_at: number;
        updated_at: number;
      }>;

      return rows.map((r) => applyProjection<T, P>(decodeRow<T>(r), options?.project));
    });
  }

  async *findStream<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: FindOptions & ProjectOpts<T, P> & SignalOpts & { batchSize?: number },
  ): AsyncIterable<P> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    const snapshot = await this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const meta = this.meta.get(collection);
      const ttlActive = meta?.ttlPath !== undefined;
      const compiled = compileFilter<T>(filter);
      const limit = validateNonNegativeInt(options?.limit, 'limit');
      const skip = validateNonNegativeInt(options?.skip, 'skip');
      const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
      const sortClause = compileSort(options?.sort);
      const limitClause =
        limit !== undefined
          ? 'LIMIT ?'
          : skip !== undefined
            ? 'LIMIT -1'
            : '';
      const offsetClause = skip !== undefined ? 'OFFSET ?' : '';
      const paginationParams: unknown[] = [];
      if (limit !== undefined) { paginationParams.push(limit); }
      if (skip !== undefined) { paginationParams.push(skip); }
      const sql = `SELECT id, data, created_at, updated_at FROM ${tableFor(collection)}
                   WHERE ${where || '1=1'} ${sortClause} ${limitClause} ${offsetClause}`;
      const rows = this.db
        .prepare(sql)
        .all(...compiled.params, ...liveParams(ttlActive), ...paginationParams) as Array<{
        id: string;
        data: string;
        created_at: number;
        updated_at: number;
      }>;
      return rows.map((row) => applyProjection<T, P>(decodeRow<T>(row), options?.project));
    });
    const batchSize = options?.batchSize ?? 100;
    let yielded = 0;
    for (const doc of snapshot) {
      if (options?.signal?.aborted) {
        break;
      }
      yield doc;
      yielded++;
      if (yielded % batchSize === 0 && options?.signal?.aborted) {
        break;
      }
    }
  }

  async findById<T extends BaseDocument>(
    collection: string,
    id: string,
    options?: SignalOpts,
  ): Promise<T | null> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const meta = this.meta.get(collection);
      const ttlActive = meta?.ttlPath !== undefined;
      const where = ttlActive ? `id = ? AND ${liveFilter(true)}` : 'id = ?';
      const row = this.db
        .prepare(
          `SELECT id, data, created_at, updated_at FROM ${tableFor(collection)} WHERE ${where}`,
        )
        .get(id, ...liveParams(ttlActive)) as
        | { id: string; data: string; created_at: number; updated_at: number }
        | undefined;
      return row ? decodeRow<T>(row) : null;
    });
  }

  async count<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: SignalOpts,
  ): Promise<number> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const meta = this.meta.get(collection);
      const ttlActive = meta?.ttlPath !== undefined;
      const compiled = compileFilter<T>(filter);
      const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
      const row = this.db
        .prepare(`SELECT COUNT(*) AS n FROM ${tableFor(collection)} WHERE ${where || '1=1'}`)
        .get(...compiled.params, ...liveParams(ttlActive)) as { n: number };
      return row.n;
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Writes
  // ──────────────────────────────────────────────────────────────────────────

  async insertOne<T extends BaseDocument>(
    collection: string,
    doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
    options?: SignalOpts,
  ): Promise<T> {
    return this.runWithTxLock(() => this.applyInsertOne(collection, doc, options));
  }

  getAccountingCapabilities(): AdapterAccountingCapabilities[] {
    return getDocumentAccountingCapabilities(this.handle, this.beforeCommit !== undefined);
  }

  private notifyBeforeCommit(collection: string, netByteDelta: number, operation: string): void {
    if (!this.beforeCommit || isExemptDocumentCollection(collection)) {
      return;
    }
    this.beforeCommit({
      store: 'document',
      collection,
      netByteDelta,
      operation,
    });
  }

  private async applyInsertOne<T extends BaseDocument>(
    collection: string,
    doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
    options?: SignalOpts,
  ): Promise<T> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const ts = now();
      const id = randomUUID();
      const body = JSON.stringify(doc ?? {});
      const expiresAt = this.computeExpiresAt(collection, doc);
      this.db
        .prepare(
          `INSERT INTO ${tableFor(collection)}(id, data, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, body, ts, ts, expiresAt);
      this.notifyBeforeCommit(collection, utf8ByteLength(body), 'insertOne');
      return { ...(doc as object), id, createdAt: ts, updatedAt: ts } as T;
    });
  }

  async insertMany<T extends BaseDocument>(
    collection: string,
    docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
    options?: SignalOpts,
  ): Promise<T[]> {
    return this.runWithTxLock(() => this.applyInsertMany(collection, docs, options));
  }

  private async applyInsertMany<T extends BaseDocument>(
    collection: string,
    docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
    options?: SignalOpts,
  ): Promise<T[]> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    if (docs.length === 0) {return [];}
    return this.runAtomic(() => {
      const out: T[] = [];
      let netByteDelta = 0;
      const stmt = this.db.prepare(
        `INSERT INTO ${tableFor(collection)}(id, data, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const doc of docs) {
        const ts = now();
        const id = randomUUID();
        const body = JSON.stringify(doc ?? {});
        const expiresAt = this.computeExpiresAt(collection, doc);
        stmt.run(id, body, ts, ts, expiresAt);
        netByteDelta += utf8ByteLength(body);
        out.push({ ...(doc as object), id, createdAt: ts, updatedAt: ts } as T);
      }
      this.notifyBeforeCommit(collection, netByteDelta, 'insertMany');
      return out;
    });
  }

  async updateById<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<T | null> {
    return this.runWithTxLock(() => this.executeUpdateById(collection, id, update, options));
  }

  private async executeUpdateById<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<T | null> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const updated = this.applyUpdateByIdWithDelta<T>(collection, id, update);
      if (!updated) {return null;}
      this.notifyBeforeCommit(collection, updated.netByteDelta, 'updateById');
      return updated.doc;
    });
  }

  async updateOne<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts & { upsert?: boolean },
  ): Promise<T | null> {
    // An independent conditional write must commit outside any open
    // transaction, even if another adapter instance owns it.
    return this.runWithTxLock(() => this.applyUpdateOne(collection, filter, update, options));
  }

  private async applyUpdateOne<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts & { upsert?: boolean },
  ): Promise<T | null> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const match = this.findFirstId(collection, filter);
      if (match) {
        const updated = this.applyUpdateByIdWithDelta<T>(collection, match, update);
        if (!updated) {return null;}
        this.notifyBeforeCommit(collection, updated.netByteDelta, 'updateOne');
        return updated.doc;
      }
      if (!options?.upsert) {return null;}
      // Upsert: synthesise a base document from the filter equalities and apply $set/$unset/$inc.
      const synthesised = synthesiseUpsertDoc<T>(filter, update);
      const ts = now();
      const id = randomUUID();
      const encoded = JSON.stringify(synthesised);
      const expiresAt = this.computeExpiresAt(collection, synthesised);
      this.db
        .prepare(
          `INSERT INTO ${tableFor(collection)}(id, data, created_at, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, encoded, ts, ts, expiresAt);
      this.notifyBeforeCommit(collection, utf8ByteLength(encoded), 'updateOne');
      return { ...(synthesised as object), id, createdAt: ts, updatedAt: ts } as T;
    });
  }

  async updateMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<number> {
    return this.runWithTxLock(() => this.applyUpdateMany(collection, filter, update, options));
  }

  private async applyUpdateMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<number> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const ids = this.findAllIds(collection, filter);
      let netByteDelta = 0;
      let count = 0;
      for (const id of ids) {
        const updated = this.applyUpdateByIdWithDelta<T>(collection, id, update);
        if (updated) {
          netByteDelta += updated.netByteDelta;
          count++;
        }
      }
      if (count > 0) {
        this.notifyBeforeCommit(collection, netByteDelta, 'updateMany');
      }
      return count;
    });
  }

  async deleteById(collection: string, id: string, options?: SignalOpts): Promise<boolean> {
    return this.runWithTxLock(() => this.applyDeleteById(collection, id, options));
  }

  private async applyDeleteById(collection: string, id: string, options?: SignalOpts): Promise<boolean> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const table = tableFor(collection);
      const row = this.db
        .prepare(`SELECT LENGTH(CAST(data AS BLOB)) AS bytes FROM ${table} WHERE id = ?`)
        .get(id) as { bytes: number } | undefined;
      const info = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      if (info.changes > 0 && row) {
        this.notifyBeforeCommit(collection, -row.bytes, 'deleteById');
      }
      return info.changes > 0;
    });
  }

  async deleteMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: SignalOpts,
  ): Promise<number> {
    return this.runWithTxLock(() => this.applyDeleteMany(collection, filter, options));
  }

  private async applyDeleteMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: SignalOpts,
  ): Promise<number> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const table = tableFor(collection);
      const meta = this.meta.get(collection);
      const ttlActive = meta?.ttlPath !== undefined;
      const compiled = compileFilter<T>(filter);
      const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
      const whereSql = where || '1=1';
      const params = [...compiled.params, ...liveParams(ttlActive)];
      const freed = this.db
        .prepare(`SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes FROM ${table} WHERE ${whereSql}`)
        .get(...params) as { bytes: number };
      const info = this.db
        .prepare(`DELETE FROM ${table} WHERE ${whereSql}`)
        .run(...params);
      if (info.changes > 0) {
        this.notifyBeforeCommit(collection, -freed.bytes, 'deleteMany');
      }
      return info.changes;
    });
  }

  async bulkWrite<T extends BaseDocument>(
    collection: string,
    ops: Array<BulkOp<T>>,
    options?: SignalOpts,
  ): Promise<BulkResult> {
    return this.runWithTxLock(() => this.applyBulkWrite(collection, ops, options));
  }

  private async applyBulkWrite<T extends BaseDocument>(
    collection: string,
    ops: Array<BulkOp<T>>,
    options?: SignalOpts,
  ): Promise<BulkResult> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.runAtomic(() => {
      const result: BulkResult = { inserted: 0, updated: 0, deleted: 0 };
      let netByteDelta = 0;
      let mutated = false;
      const table = tableFor(collection);
      for (const op of ops) {
        if (op.type === 'insert') {
          const ts = now();
          const id = randomUUID();
          const encoded = JSON.stringify(op.doc ?? {});
          const expiresAt = this.computeExpiresAt(collection, op.doc);
          this.db
            .prepare(
              `INSERT INTO ${table}(id, data, created_at, updated_at, expires_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(id, encoded, ts, ts, expiresAt);
          netByteDelta += utf8ByteLength(encoded);
          mutated = true;
          result.inserted++;
        } else if (op.type === 'update') {
          const id = this.findFirstId<T>(collection, op.filter);
          if (id) {
            const updated = this.applyUpdateByIdWithDelta<T>(collection, id, op.update);
            if (updated) {
              netByteDelta += updated.netByteDelta;
              mutated = true;
              result.updated++;
            }
          } else if (op.upsert) {
            const ts = now();
            const id = randomUUID();
            const synthesised = synthesiseUpsertDoc<T>(op.filter, op.update);
            const encoded = JSON.stringify(synthesised);
            const expiresAt = this.computeExpiresAt(collection, synthesised);
            this.db
              .prepare(
                `INSERT INTO ${table}(id, data, created_at, updated_at, expires_at)
                 VALUES (?, ?, ?, ?, ?)`,
              )
              .run(id, encoded, ts, ts, expiresAt);
            netByteDelta += utf8ByteLength(encoded);
            mutated = true;
            result.inserted++;
          }
        } else if (op.type === 'delete') {
          const meta = this.meta.get(collection);
          const ttlActive = meta?.ttlPath !== undefined;
          const compiled = compileFilter<T>(op.filter);
          const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
          const whereSql = where || '1=1';
          const params = [...compiled.params, ...liveParams(ttlActive)];
          const freed = this.db
            .prepare(`SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes FROM ${table} WHERE ${whereSql}`)
            .get(...params) as { bytes: number };
          const info = this.db
            .prepare(`DELETE FROM ${table} WHERE ${whereSql}`)
            .run(...params);
          if (info.changes > 0) {
            netByteDelta -= freed.bytes;
            mutated = true;
          }
          result.deleted += info.changes;
        }
      }
      if (mutated) {
        this.notifyBeforeCommit(collection, netByteDelta, 'bulkWrite');
      }
      return result;
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Transactions
  // ──────────────────────────────────────────────────────────────────────────

  async transaction<T>(fn: (tx: IDocumentTransaction) => Promise<T>): Promise<T> {
    this.checkOpen();
    return this.handle.runTransaction(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(this.makeTxFacade());
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* nothing we can do */
        }
        throw err;
      } finally {
        this.inTransaction = false;
      }
    });
  }

  private makeTxFacade(): IDocumentTransaction {
    // Inside a transaction we already hold the connection — every operation
    // routes through the same statements. The facade re-uses the parent
    // methods but bypasses the mutex (we're already exclusive) and the
    // BEGIN/COMMIT scaffolding via `runAtomic` (`inTransaction` flag below).
    this.inTransaction = true;
    const wrap = <A extends unknown[], R>(impl: (...args: A) => Promise<R>): ((...args: A) => Promise<R>) =>
      (...args: A) => impl.apply(this, args);

    return {
      find: wrap(this.find as never),
      findById: wrap(this.findById as never),
      count: wrap(this.count as never),
      insertOne: wrap(this.applyInsertOne as never),
      insertMany: wrap(this.insertMany as never),
      updateOne: wrap(this.applyUpdateOne as never),
      updateMany: wrap(this.applyUpdateMany as never),
      updateById: wrap(this.executeUpdateById as never),
      deleteMany: wrap(this.applyDeleteMany as never),
      deleteById: wrap(this.applyDeleteById as never),
    } as unknown as IDocumentTransaction;
  }

  /** Set true while inside a `transaction()` callback. Suppresses nested BEGIN/COMMIT. */
  private inTransaction = false;

  private runAtomic<R>(fn: () => R): R {
    if (this.inTransaction || this.db.inTransaction) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────────────────────

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      this.db.prepare('SELECT 1').get();
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, latencyMs: Date.now() - start };
    }
  }

  async close(_options?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    if (this.sweepHandle) {
      clearInterval(this.sweepHandle);
      this.sweepHandle = null;
    }
    this.handle.release();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Internals
  // ──────────────────────────────────────────────────────────────────────────

  private checkOpen(): void {
    if (this.closed) {throw new Error('Document database is closed');}
  }

  private getRowForUpdateWithSize<T extends BaseDocument>(
    collection: string,
    id: string,
  ): { doc: T; byteLength: number } | null {
    const meta = this.meta.get(collection);
    const ttlActive = meta?.ttlPath !== undefined;
    const where = ttlActive ? `id = ? AND ${liveFilter(true)}` : 'id = ?';
    const row = this.db
      .prepare(
        `SELECT id, data, created_at, updated_at FROM ${tableFor(collection)} WHERE ${where}`,
      )
      .get(id, ...liveParams(ttlActive)) as
      | { id: string; data: string; created_at: number; updated_at: number }
      | undefined;
    if (!row) {return null;}
    return {
      doc: decodeRow<T>(row),
      byteLength: utf8ByteLength(row.data),
    };
  }

  private applyUpdateByIdWithDelta<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
  ): { doc: T; netByteDelta: number } | null {
    const current = this.getRowForUpdateWithSize<T>(collection, id);
    if (!current) {return null;}
    const next = applyUpdate(current.doc, update);
    const ts = now();
    const expiresAt = this.computeExpiresAt(collection, next);
    const { id: _i, createdAt: _c, updatedAt: _u, ...body } = next;
    const encoded = JSON.stringify(body);
    this.db
      .prepare(
        `UPDATE ${tableFor(collection)}
         SET data = ?, updated_at = ?, expires_at = ?
         WHERE id = ?`,
      )
      .run(encoded, ts, expiresAt, id);
    return {
      doc: { ...next, updatedAt: ts } as T,
      netByteDelta: utf8ByteLength(encoded) - current.byteLength,
    };
  }

  private findFirstId<T>(collection: string, filter: DocumentFilter<T>): string | null {
    const meta = this.meta.get(collection);
    const ttlActive = meta?.ttlPath !== undefined;
    const compiled = compileFilter<T>(filter);
    const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
    const row = this.db
      .prepare(`SELECT id FROM ${tableFor(collection)} WHERE ${where || '1=1'} LIMIT 1`)
      .get(...compiled.params, ...liveParams(ttlActive)) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private findAllIds<T>(collection: string, filter: DocumentFilter<T>): string[] {
    const meta = this.meta.get(collection);
    const ttlActive = meta?.ttlPath !== undefined;
    const compiled = compileFilter<T>(filter);
    const where = [compiled.where, liveFilter(ttlActive)].filter(Boolean).join(' AND ');
    const rows = this.db
      .prepare(`SELECT id FROM ${tableFor(collection)} WHERE ${where || '1=1'}`)
      .all(...compiled.params, ...liveParams(ttlActive)) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  private computeExpiresAt(collection: string, doc: unknown): number | null {
    const meta = this.meta.get(collection);
    if (!meta?.ttlPath || meta.ttlMs === undefined) {return null;}
    const value = (doc as Record<string, unknown>)[meta.ttlPath];
    if (typeof value !== 'number') {return null;}
    return value + meta.ttlMs;
  }

  sweepTTL(): number {
    if (this.closed || this.db.inTransaction) {return 0;}
    const t = now();
    let totalBytesFreed = 0;
    for (const [name] of this.meta) {
      try {
        const table = tableFor(name);
        const freed = this.runAtomic(() => {
          const row = this.db
            .prepare(
              `SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS bytes_freed
               FROM ${table}
               WHERE expires_at IS NOT NULL AND expires_at <= ?`,
            )
            .get(t) as { bytes_freed: number };
          const info = this.db
            .prepare(`DELETE FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= ?`)
            .run(t);
          if (info.changes > 0 && row.bytes_freed > 0 && !isExemptDocumentCollection(name)) {
            this.onBytesFreed?.({
              store: 'document',
              collection: name,
              bytesFreed: row.bytes_freed,
            });
            return row.bytes_freed;
          }
          return 0;
        });
        totalBytesFreed += freed;
      } catch {
        /* table may have been dropped externally — ignore */
      }
    }
    return totalBytesFreed;
  }

}

const compileSort = (sort?: Record<string, 1 | -1>): string => {
  if (!sort) {return '';}
  const parts = Object.entries(sort).map(([k, dir]) => {
    const col = k === 'id' ? 'id'
      : k === 'createdAt' ? 'created_at'
        : k === 'updatedAt' ? 'updated_at'
          : jsonExtract(k);
    return `${col} ${dir === -1 ? 'DESC' : 'ASC'}`;
  });
  return `ORDER BY ${parts.join(', ')}`;
};

const synthesiseFromFilter = <T>(filter: DocumentFilter<T>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(filter)) {
    if (k.startsWith('$')) {continue;}
    if (v === null || v === undefined) {continue;}
    if (typeof v === 'object' && !Array.isArray(v)) {
      const ops = v as FilterOperators<unknown>;
      if ('$eq' in ops && ops.$eq !== undefined && ops.$eq !== null) {
        out[k] = ops.$eq;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
};

const synthesiseUpsertDoc = <T extends BaseDocument>(
  filter: DocumentFilter<T>,
  update: DocumentUpdate<T>,
): Omit<T, 'id' | 'createdAt' | 'updatedAt'> => {
  const base = {
    ...synthesiseFromFilter(filter),
    id: '',
    createdAt: 0,
    updatedAt: 0,
  } as T;
  const applied = applyUpdate(base, update);
  const { id: _i, createdAt: _c, updatedAt: _u, ...body } = applied;
  return body as Omit<T, 'id' | 'createdAt' | 'updatedAt'>;
};

export const createSqliteDocumentDatabase = (config: SqliteDocumentConfig): SqliteDocumentDatabase =>
  new SqliteDocumentDatabase(config);
