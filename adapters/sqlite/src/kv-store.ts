/**
 * @module @kb-labs/adapters-sqlite/kv-store
 *
 * SQLite implementation of `IKVStore` backed by `better-sqlite3`.
 *
 * Storage layout: a single table
 *   `kv(key TEXT PRIMARY KEY, value TEXT, expires_at INTEGER NULL, version INTEGER NOT NULL DEFAULT 1)`
 *
 * - `value` stores the JSON-encoded payload (any JSON-serialisable value).
 * - `expires_at` is the absolute Unix ms when the entry stops being visible.
 * - `version` is bumped on every write — currently used by `cas` and reserved
 *    for future optimistic-concurrency clients.
 *
 * The adapter can share the underlying `better-sqlite3` handle with
 * `SqliteDocumentDatabase` so that both ride on a single file / WAL.
 */

import type Database from 'better-sqlite3';
import type {
  IKVStore,
  SetOpts,
  SignalOpts,
} from '@kb-labs/sdk';
import { acquireHandle, type SharedHandle } from './shared-handle.js';
import type { PlatformDataContext } from '@kb-labs/sdk/adapters';
import type { AdapterAccountingCapabilities } from '@kb-labs/sdk/adapters';
import {
  getKVAccountingCapabilities,
  isExemptKVKey,
  utf8ByteLength,
  type QuotaBeforeCommitHook,
  type QuotaOnBytesFreedHook,
} from './quota-enforcer.js';

const TABLE = '_kb_kv';
const SQL_CHUNK_SIZE = 500;

const now = (): number => Date.now();

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
};

const validateTtlMs = (ttlMs: number | undefined, caller: string): void => {
  if (ttlMs === undefined) { return; }
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`${caller}: ttlMs must be a finite positive number`);
  }
};

const encode = (v: unknown): string => JSON.stringify(v);
const decode = <T>(raw: string | null): T | null => (raw === null ? null : JSON.parse(raw) as T);

export interface SqliteKVConfig {
  filename: string;
  platformData?: PlatformDataContext;
  readonly?: boolean;
  wal?: boolean;
  /** TTL sweeper interval in ms (default 30_000). Set to 0 to disable. */
  ttlSweepIntervalMs?: number;
  /** Optional document database filename used to verify physical SQLite co-location. */
  docFilename?: string;
  /** Optional synchronous pre-commit capacity enforcer invoked inside BEGIN IMMEDIATE. */
  beforeCommit?: QuotaBeforeCommitHook;
  /** Optional hook invoked inside the TTL sweeper tx with exact freed bytes. */
  onBytesFreed?: QuotaOnBytesFreedHook;
}

export class SqliteKVStore implements IKVStore {
  private readonly db: Database.Database;
  private readonly handle: SharedHandle;
  private readonly docFilename?: string;
  private readonly beforeCommit?: QuotaBeforeCommitHook;
  private readonly onBytesFreed?: QuotaOnBytesFreedHook;
  private sweepHandle: NodeJS.Timeout | null = null;
  private sweepInFlight = false;
  private closed = false;

  constructor(config: SqliteKVConfig) {
    this.handle = acquireHandle({
      filename: config.filename,
      readonly: config.readonly,
      wal: config.wal,
    });
    this.db = this.handle.handle;
    this.docFilename = config.docFilename;
    this.beforeCommit = config.beforeCommit;
    this.onBytesFreed = config.onBytesFreed;

    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER,
        version INTEGER NOT NULL DEFAULT 1
      ) STRICT`,
    );
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE}_expires ON ${TABLE}(expires_at) WHERE expires_at IS NOT NULL`);

    const interval = config.ttlSweepIntervalMs ?? 30_000;
    if (interval > 0) {
      this.sweepHandle = setInterval(() => { void this.sweep(); }, interval).unref();
    }
  }

  getAccountingCapabilities(docFilename?: string): AdapterAccountingCapabilities[] {
    return getKVAccountingCapabilities(
      this.handle,
      docFilename ?? this.docFilename,
      this.beforeCommit !== undefined,
    );
  }

  private notifyBeforeCommit(key: string | undefined, netByteDelta: number, operation: string): void {
    if (!this.beforeCommit) {
      return;
    }
    if (key !== undefined && isExemptKVKey(key)) {
      return;
    }
    this.beforeCommit({
      store: 'kv',
      ...(key !== undefined ? { key } : {}),
      netByteDelta,
      operation,
    });
  }

  private getExistingRowBytes(key: string): number {
    // Intentionally does NOT filter by expires_at: overwriting or deleting an
    // expired unswept row must subtract expiredOldBytes in the same tx so the
    // later TTL sweeper never double-subtracts.
    const row = this.db
      .prepare(`SELECT LENGTH(CAST(value AS BLOB)) AS bytes FROM ${TABLE} WHERE key = ?`)
      .get(key) as { bytes: number } | undefined;
    return row?.bytes ?? 0;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Reads
  // ──────────────────────────────────────────────────────────────────────────

  async get<T = unknown>(key: string, options?: SignalOpts): Promise<T | null> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const row = this.db
        .prepare(
          `SELECT value FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(key, now()) as { value: string } | undefined;
      return row ? decode<T>(row.value) : null;
    });
  }

  async getMany<T = unknown>(keys: string[], options?: SignalOpts): Promise<Array<T | null>> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    if (keys.length === 0) {return [];}
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const map = new Map<string, string>();
      for (let i = 0; i < keys.length; i += SQL_CHUNK_SIZE) {
        const chunk = keys.slice(i, i + SQL_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT key, value FROM ${TABLE}
             WHERE key IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .all(...chunk, ts) as Array<{ key: string; value: string }>;
        for (const r of rows) {
          map.set(r.key, r.value);
        }
      }
      return keys.map((k) => {
        const v = map.get(k);
        return v === undefined ? null : decode<T>(v);
      });
    });
  }

  async exists(key: string, options?: SignalOpts): Promise<boolean> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const row = this.db
        .prepare(
          `SELECT 1 AS hit FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(key, now()) as { hit: number } | undefined;
      return row !== undefined;
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Writes
  // ──────────────────────────────────────────────────────────────────────────

  async set<T = unknown>(key: string, value: T, options?: SetOpts): Promise<boolean> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    if (options?.ifNotExists && options.ifExists) {
      throw new Error('set: ifNotExists and ifExists are mutually exclusive');
    }
    validateTtlMs(options?.ttlMs, 'set');
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const expiresAt = options?.ttlMs !== undefined ? ts + options.ttlMs : null;
      const encoded = encode(value);
      const newBytes = utf8ByteLength(encoded);

      if (options?.ifNotExists) {
        return this.runAtomic(() => {
          const oldBytes = this.getExistingRowBytes(key);
          // Replace if expired so callers can reclaim expired keys via ifNotExists.
          const info = this.db
            .prepare(
              `INSERT INTO ${TABLE}(key, value, expires_at, version) VALUES (?, ?, ?, 1)
               ON CONFLICT(key) DO UPDATE SET
                 value = excluded.value,
                 expires_at = excluded.expires_at,
                 version = ${TABLE}.version + 1
               WHERE ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= ?`,
            )
            .run(key, encoded, expiresAt, ts);
          if (info.changes > 0) {
            this.notifyBeforeCommit(key, newBytes - oldBytes, 'setIfNotExists');
            return true;
          }
          return false;
        });
      }

      if (options?.ifExists) {
        return this.runAtomic(() => {
          const oldBytes = this.getExistingRowBytes(key);
          const info = this.db
            .prepare(
              `UPDATE ${TABLE} SET value = ?, expires_at = ?, version = version + 1
               WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
            )
            .run(encoded, expiresAt, key, ts);
          if (info.changes > 0) {
            this.notifyBeforeCommit(key, newBytes - oldBytes, 'set');
            return true;
          }
          return false;
        });
      }

      return this.runAtomic(() => {
        const oldBytes = this.getExistingRowBytes(key);
        this.db
          .prepare(
            `INSERT INTO ${TABLE}(key, value, expires_at, version) VALUES (?, ?, ?, 1)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               expires_at = excluded.expires_at,
               version = ${TABLE}.version + 1`,
          )
          .run(key, encoded, expiresAt);
        this.notifyBeforeCommit(key, newBytes - oldBytes, 'set');
        return true;
      });
    });
  }

  async setMany<T = unknown>(
    entries: Array<{ key: string; value: T; ttlMs?: number }>,
    options?: SignalOpts,
  ): Promise<void> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    if (entries.length === 0) {return;}
    for (const entry of entries) {
      validateTtlMs(entry.ttlMs, 'setMany');
    }
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const stmt = this.db.prepare(
        `INSERT INTO ${TABLE}(key, value, expires_at, version) VALUES (?, ?, ?, 1)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           expires_at = excluded.expires_at,
           version = ${TABLE}.version + 1`,
      );
      this.runAtomic(() => {
        const currentBytesByKey = new Map<string, number>();
        let netByteDelta = 0;
        let hasGovernedEntry = false;
        for (const { key, value, ttlMs } of entries) {
          const encoded = encode(value);
          const expiresAt = ttlMs !== undefined ? ts + ttlMs : null;
          if (!isExemptKVKey(key)) {
            let oldBytes = currentBytesByKey.get(key);
            if (oldBytes === undefined) {
              oldBytes = this.getExistingRowBytes(key);
            }
            const newBytes = utf8ByteLength(encoded);
            netByteDelta += newBytes - oldBytes;
            currentBytesByKey.set(key, newBytes);
            hasGovernedEntry = true;
          }
          stmt.run(key, encoded, expiresAt);
        }
        if (hasGovernedEntry) {
          this.notifyBeforeCommit(undefined, netByteDelta, 'setMany');
        }
      });
    });
  }

  async setIfNotExists<T = unknown>(
    key: string,
    value: T,
    options?: { ttlMs?: number } & SignalOpts,
  ): Promise<boolean> {
    return this.set(key, value, {
      ifNotExists: true,
      ttlMs: options?.ttlMs,
      signal: options?.signal,
    });
  }

  async delete(key: string, options?: SignalOpts): Promise<boolean> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      return this.runAtomic(() => {
        const oldBytes = this.getExistingRowBytes(key);
        const info = this.db.prepare(`DELETE FROM ${TABLE} WHERE key = ?`).run(key);
        if (info.changes > 0 && oldBytes > 0) {
          this.notifyBeforeCommit(key, -oldBytes, 'delete');
        }
        return info.changes > 0;
      });
    });
  }

  async cas<T = unknown>(
    key: string,
    expected: T,
    next: T,
    options?: { ttlMs?: number } & SignalOpts,
  ): Promise<boolean> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    validateTtlMs(options?.ttlMs, 'cas');
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const expiresAt = options?.ttlMs !== undefined ? ts + options.ttlMs : null;

      return this.runAtomic(() => {
        const row = this.db
          .prepare(
            `SELECT value FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .get(key, ts) as { value: string } | undefined;
        if (!row) {
          return false;
        }
        if (!deepEqual(JSON.parse(row.value) as unknown, expected as unknown)) {
          return false;
        }
        const encodedNext = encode(next);
        const oldBytes = utf8ByteLength(row.value);
        const newBytes = utf8ByteLength(encodedNext);
        // Only update expires_at when caller explicitly passed one — otherwise preserve existing TTL.
        if (options?.ttlMs !== undefined) {
          this.db
            .prepare(
              `UPDATE ${TABLE} SET value = ?, expires_at = ?, version = version + 1 WHERE key = ?`,
            )
            .run(encodedNext, expiresAt, key);
        } else {
          this.db
            .prepare(
              `UPDATE ${TABLE} SET value = ?, version = version + 1 WHERE key = ?`,
            )
            .run(encodedNext, key);
        }
        this.notifyBeforeCommit(key, newBytes - oldBytes, 'cas');
        return true;
      });
    });
  }

  async incr(
    key: string,
    delta = 1,
    options?: { ttlMs?: number } & SignalOpts,
  ): Promise<number> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    validateTtlMs(options?.ttlMs, 'incr');
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const expiresAt = options?.ttlMs !== undefined ? ts + options.ttlMs : null;

      return this.runAtomic(() => {
        const row = this.db
          .prepare(
            `SELECT value FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .get(key, ts) as { value: string } | undefined;
        let nextValue: number;
        let oldBytes: number;
        let encodedNext: string;
        if (!row) {
          nextValue = delta;
          encodedNext = encode(nextValue);
          oldBytes = this.getExistingRowBytes(key);
          this.db
            .prepare(
              `INSERT INTO ${TABLE}(key, value, expires_at, version) VALUES (?, ?, ?, 1)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, version = ${TABLE}.version + 1`,
            )
            .run(key, encodedNext, expiresAt);
        } else {
          const current = JSON.parse(row.value) as unknown;
          if (typeof current !== 'number' || !Number.isFinite(current)) {
            throw new Error(`incr: existing value at '${key}' is not a number`);
          }
          nextValue = current + delta;
          encodedNext = encode(nextValue);
          oldBytes = utf8ByteLength(row.value);
          // Only update expires_at when caller explicitly passed one — otherwise leave existing TTL alone.
          if (options?.ttlMs !== undefined) {
            this.db
              .prepare(`UPDATE ${TABLE} SET value = ?, expires_at = ?, version = version + 1 WHERE key = ?`)
              .run(encodedNext, expiresAt, key);
          } else {
            this.db
              .prepare(`UPDATE ${TABLE} SET value = ?, version = version + 1 WHERE key = ?`)
              .run(encodedNext, key);
          }
        }
        this.notifyBeforeCommit(key, utf8ByteLength(encodedNext) - oldBytes, 'incr');
        return nextValue;
      });
    });
  }

  async ttl(key: string): Promise<number | null> {
    this.checkOpen();
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      const ts = now();
      const row = this.db
        .prepare(
          `SELECT expires_at FROM ${TABLE} WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(key, ts) as { expires_at: number | null } | undefined;
      if (!row || row.expires_at === null) {return null;}
      return row.expires_at - ts;
    });
  }

  async expire(key: string, ttlMs: number): Promise<boolean> {
    this.checkOpen();
    validateTtlMs(ttlMs, 'expire');
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      const ts = now();
      return this.runAtomic(() => {
        const info = this.db
          .prepare(
            `UPDATE ${TABLE} SET expires_at = ? WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .run(ts + ttlMs, key, ts);
        if (info.changes > 0) {
          this.notifyBeforeCommit(key, 0, 'expire');
          return true;
        }
        return false;
      });
    });
  }

  async persist(key: string): Promise<boolean> {
    this.checkOpen();
    return this.handle.runWithTxLock(async () => {
      this.checkOpen();
      const ts = now();
      return this.runAtomic(() => {
        const info = this.db
          .prepare(
            `UPDATE ${TABLE} SET expires_at = NULL WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)`,
          )
          .run(key, ts);
        if (info.changes > 0) {
          this.notifyBeforeCommit(key, 0, 'persist');
          return true;
        }
        return false;
      });
    });
  }

  async *scan(
    prefix?: string,
    options?: { batchSize?: number } & SignalOpts,
  ): AsyncIterable<{ key: string; value: unknown }> {
    this.checkOpen();
    throwIfAborted(options?.signal);
    const snapshot = await this.handle.runWithTxLock(async () => {
      this.checkOpen();
      throwIfAborted(options?.signal);
      const ts = now();
      const sql = prefix
        ? `SELECT key, value FROM ${TABLE} WHERE key LIKE ? ESCAPE '\\' AND (expires_at IS NULL OR expires_at > ?) ORDER BY key`
        : `SELECT key, value FROM ${TABLE} WHERE expires_at IS NULL OR expires_at > ? ORDER BY key`;
      const stmt = this.db.prepare(sql);
      const rows = (prefix
        ? stmt.all(likeEscape(prefix) + '%', ts)
        : stmt.all(ts)) as Array<{ key: string; value: string }>;
      return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
    });
    const batchSize = options?.batchSize ?? 100;
    let count = 0;
    for (const entry of snapshot) {
      if (options?.signal?.aborted) {break;}
      yield entry;
      count++;
      if (count % batchSize === 0 && options?.signal?.aborted) {break;}
    }
  }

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

  private runAtomic<R>(fn: () => R): R {
    if (this.db.inTransaction) {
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

  private checkOpen(): void {
    if (this.closed) {throw new Error('KV store is closed');}
  }

  async sweep(): Promise<number> {
    if (this.closed || this.db.inTransaction || this.sweepInFlight) {return 0;}
    this.sweepInFlight = true;
    let bytesFreed = 0;
    try {
      await this.handle.mutex.runExclusive(async () => {
        if (this.closed || this.db.inTransaction) {return;}
        try {
          const ts = now();
          bytesFreed = this.runAtomic(() => {
            const row = this.db
              .prepare(
                `SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) AS bytes_freed
                 FROM ${TABLE}
                 WHERE expires_at IS NOT NULL AND expires_at <= ?
                   AND key NOT LIKE 'auth:%' AND key NOT LIKE 'sys:%'`,
              )
              .get(ts) as { bytes_freed: number };
            const info = this.db
              .prepare(`DELETE FROM ${TABLE} WHERE expires_at IS NOT NULL AND expires_at <= ?`)
              .run(ts);
            if (info.changes > 0 && row.bytes_freed > 0) {
              this.onBytesFreed?.({
                store: 'kv',
                bytesFreed: row.bytes_freed,
              });
              return row.bytes_freed;
            }
            return 0;
          });
        } catch {
          /* table dropped externally — ignore */
        }
      });
    } finally {
      this.sweepInFlight = false;
    }
    return bytesFreed;
  }
}

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {return true;}
  if (a === null || b === null) {return false;}
  if (typeof a !== typeof b) {return false;}
  if (typeof a !== 'object') {return false;}
  if (Array.isArray(a) !== Array.isArray(b)) {return false;}
  if (Array.isArray(a)) {
    const ba = b as unknown[];
    if (a.length !== ba.length) {return false;}
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], ba[i])) {return false;}
    }
    return true;
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) {return false;}
  for (const k of ka) {
    if (!deepEqual(ra[k], rb[k])) {return false;}
  }
  return true;
};

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

export const createSqliteKVStore = (config: SqliteKVConfig): SqliteKVStore =>
  new SqliteKVStore(config);
