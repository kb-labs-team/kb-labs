/**
 * @module @kb-labs/adapters-sqlite/shared-handle
 *
 * Process-wide cache of `better-sqlite3` handles keyed by resolved filename.
 *
 * Why this exists: the package exports two adapter factories — Document at
 * the main entry and KV at the `/kv` subpath. When both are configured
 * against the same database file (the recommended setup), we want them to
 * ride a single handle so:
 *   - WAL is opened once,
 *   - PRAGMAs are set once,
 *   - the TTL sweeper isn't duplicated,
 *   - transactions on one adapter don't fight transactions on the other,
 *   - `close()` from either side is idempotent and bounded by refcount.
 *
 * Distinct filenames get distinct handles. `:memory:` is special-cased: it
 * is never shared (each call gets a fresh in-process database, which is
 * what tests expect).
 */

import Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export class Mutex {
  private chain: Promise<unknown> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    const next = new Promise<void>((res) => { release = res; });
    this.chain = previous.then(() => next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

interface SharedEntry {
  handle: Database.Database;
  mutex: Mutex;
  txContext: AsyncLocalStorage<symbol>;
  activeTxToken: symbol | null;
  refCount: number;
  readonly: boolean;
}

const cache = new Map<string, SharedEntry>();

const isMemoryFilename = (filename: string): boolean => {
  const trimmed = filename.trim();
  return trimmed === '' || trimmed === ':memory:' || trimmed.startsWith(':memory:');
};

const resolveKey = (filename: string): string => {
  if (isMemoryFilename(filename)) { return ''; }
  return resolve(filename);
};

export interface AcquireOpts {
  filename: string;
  readonly?: boolean;
  wal?: boolean;
}

export interface SharedHandle {
  handle: Database.Database;
  mutex: Mutex;
  txContext: AsyncLocalStorage<symbol>;
  readonly: boolean;
  /** Resolved physical file path, or `null` for ephemeral `:memory:` handles. */
  readonly resolvedFilename: string | null;
  runWithTxLock: <T>(fn: () => Promise<T>) => Promise<T>;
  runTransaction: <T>(fn: () => Promise<T>) => Promise<T>;
  release: () => void;
}

/**
 * Return the resolved physical SQLite file path for a handle or raw filename,
 * or `null` for `:memory:` / empty filenames.
 */
export function getResolvedFilename(
  handleOrFilename: SharedHandle | string | null | undefined,
): string | null {
  if (!handleOrFilename) { return null; }
  if (typeof handleOrFilename === 'string') {
    const key = resolveKey(handleOrFilename);
    return key === '' ? null : key;
  }
  return handleOrFilename.resolvedFilename;
}

/**
 * Return `true` ONLY when both document and KV filenames/handles resolve to
 * the exact same non-`:memory:` physical file path.
 *
 * Distinct files or `:memory:` handles return `false`, requiring callers to
 * treat `kvStore.stored_bytes` as `monitored_reconciled` and reject `hard`
 * enforcement with `400 KB_QUOTA_CAPABILITY_UNSUPPORTED`.
 */
export function areHandlesColocated(
  docFilename: SharedHandle | string | null | undefined,
  kvFilename: SharedHandle | string | null | undefined,
): boolean {
  const resolvedDoc = getResolvedFilename(docFilename);
  const resolvedKv = getResolvedFilename(kvFilename);
  if (resolvedDoc === null || resolvedKv === null) {
    return false;
  }
  return resolvedDoc === resolvedKv;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export function acquireHandle(opts: AcquireOpts): SharedHandle {
  const requestedReadonly = opts.readonly ?? false;

  if (isMemoryFilename(opts.filename)) {
    const handle = new Database(':memory:', { readonly: requestedReadonly });
    handle.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    handle.pragma('foreign_keys = ON');
    handle.pragma('case_sensitive_like = ON');
    const entry: SharedEntry = {
      handle,
      mutex: new Mutex(),
      txContext: new AsyncLocalStorage<symbol>(),
      activeTxToken: null,
      refCount: 1,
      readonly: requestedReadonly,
    };
    return wrapMemory(entry);
  }

  const key = resolveKey(opts.filename);
  const existing = cache.get(key);
  if (existing) {
    if (existing.readonly !== requestedReadonly) {
      throw new Error(
        `Cannot open SQLite database '${key}' with readonly=${requestedReadonly}: already open with readonly=${existing.readonly}`,
      );
    }
    existing.refCount++;
    return wrap(key, existing);
  }

  // Ensure parent directory exists — better-sqlite3 does not create it.
  if (!requestedReadonly) {
    mkdirSync(dirname(key), { recursive: true });
  }

  const handle = new Database(key, { readonly: requestedReadonly });
  // Set busy_timeout before switching journal_mode so concurrent openers wait instead of throwing SQLITE_BUSY.
  handle.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
  if (!requestedReadonly && opts.wal !== false) {
    handle.pragma('journal_mode = WAL');
    handle.pragma('synchronous = NORMAL');
  }
  if (!opts.readonly) {
    handle.pragma('temp_store = MEMORY');
    handle.pragma('cache_size = -16000');
  }
  handle.pragma('foreign_keys = ON');
  // Make LIKE case-sensitive — the $startsWith / $contains / $endsWith
  // operators in IDocumentDatabase are defined as case-sensitive and
  // SQLite's default ASCII-fold violates that contract.
  handle.pragma('case_sensitive_like = ON');

  const entry: SharedEntry = {
    handle,
    mutex: new Mutex(),
    txContext: new AsyncLocalStorage<symbol>(),
    activeTxToken: null,
    refCount: 1,
    readonly: requestedReadonly,
  };
  cache.set(key, entry);
  return wrap(key, entry);
}

const makeRunWithTxLock = (entry: SharedEntry) =>
  <T>(fn: () => Promise<T>): Promise<T> => {
    const token = entry.txContext.getStore();
    if (token !== undefined && token === entry.activeTxToken) {
      return fn();
    }
    return entry.mutex.runExclusive(fn);
  };

const makeRunTransaction = (entry: SharedEntry) =>
  <T>(fn: () => Promise<T>): Promise<T> =>
    entry.mutex.runExclusive(async () => {
      const token = Symbol('sqlite-tx');
      entry.activeTxToken = token;
      try {
        return await entry.txContext.run(token, fn);
      } finally {
        entry.activeTxToken = null;
      }
    });

const wrapMemory = (entry: SharedEntry): SharedHandle => {
  let released = false;
  return {
    handle: entry.handle,
    mutex: entry.mutex,
    txContext: entry.txContext,
    readonly: entry.readonly,
    resolvedFilename: null,
    runWithTxLock: makeRunWithTxLock(entry),
    runTransaction: makeRunTransaction(entry),
    release: () => {
      if (released) { return; }
      released = true;
      entry.refCount--;
      try { entry.handle.close(); } catch { /* already closed */ }
    },
  };
};

const wrap = (key: string, entry: SharedEntry): SharedHandle => {
  let released = false;
  return {
    handle: entry.handle,
    mutex: entry.mutex,
    txContext: entry.txContext,
    readonly: entry.readonly,
    resolvedFilename: key,
    runWithTxLock: makeRunWithTxLock(entry),
    runTransaction: makeRunTransaction(entry),
    release: () => {
      if (released) { return; }
      released = true;
      entry.refCount--;
      if (entry.refCount <= 0) {
        cache.delete(key);
        try { entry.handle.close(); } catch { /* already closed */ }
      }
    },
  };
};
