/**
 * @module @kb-labs/adapters-mongodb
 *
 * MongoDB implementation of `IDocumentDatabase`.
 *
 * Storage model:
 * - Each platform "collection" maps 1:1 to a Mongo collection of the same
 *   name. Documents are stored at the top level (no envelope) — the
 *   contract's three system fields (`id`, `createdAt`, `updatedAt`) become
 *   `_id` (string ULID), and two Unix-ms `Date` / `number` fields.
 * - `id` ↔ `_id` is translated transparently on every boundary so callers
 *   never see Mongo's `_id` naming.
 *
 * Filter / update translation:
 * - Most operators (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`,
 *   `$nin`, `$exists`, `$and`, `$or`, `$set`, `$unset`, `$inc`) map 1:1.
 * - `$startsWith` / `$contains` / `$endsWith` become anchored `$regex`
 *   patterns with their argument escaped, in case-sensitive mode — matches
 *   the contract's portable substring semantics.
 *
 * Transactions / bulkWrite:
 * - `bulkWrite` and `insertMany` run inside a Mongo session-level
 *   transaction so they're truly atomic (no partial inserts). This
 *   requires the Mongo deployment to be a replica set — single-node
 *   `mongod` will throw on the first `startTransaction`. That's a
 *   deployment caveat, not a contract divergence.
 *
 * TTL:
 * - `ensureCollection({ indexes: [{ path, ttl }] })` creates a Mongo TTL
 *   index with `expireAfterSeconds = ttl / 1000`. The adapter stores the
 *   indexed field as a `Date` so Mongo's TTL monitor can sweep it; the
 *   value remains a Unix-ms `number` to the caller.
 *
 * What is intentionally NOT here:
 * - Aggregation pipeline, change streams, text search, `$lookup`, full
 *   regex (PCRE flavours) — these are Mongo-only and would break the
 *   abstraction.
 */

import { randomUUID } from 'node:crypto';
import {
  MongoClient,
  type Db,
  type ClientSession,
  type Filter,
  type Sort,
  type UpdateFilter,
  type AnyBulkWriteOperation,
  type IndexSpecification,
} from 'mongodb';
import {
  validateObsoleteIndexes,
  type IDocumentDatabase,
  type IDocumentTransaction,
  type BaseDocument,
  type DocumentFilter,
  type DocumentUpdate,
  type FindOptions,
  type ProjectOpts,
  type SignalOpts,
  type EnsureCollectionOpts,
  type IndexSpec,
  type BulkOp,
  type BulkResult,
} from '@kb-labs/sdk/adapters';

export { manifest } from './manifest.js';

const META_COLLECTION = '_kb_collections';

interface CollectionMeta {
  ttlPath?: string;
  ttlMs?: number;
}

interface MetaDoc {
  _id: string;            // collection name
  ttlPath?: string;
  ttlMs?: number;
}

export interface MongoDBConfig {
  /** Connection URI without a database path, e.g. `mongodb://127.0.0.1:27017`. */
  uri?: string;
  /** Database name. Used together with `uri`. */
  database?: string;
  /**
   * Single connection string with the database in the path, e.g.
   * `mongodb://127.0.0.1:27017/kblabs`. Provided as an alternative to the
   * `uri` + `database` pair so the adapter matches the platform's `url`
   * convention (the same one the Redis adapter uses). When `url` is set,
   * `uri` and `database` are derived from it.
   */
  url?: string;
  /** Connection pool size (default: 10). Overridden by `options.maxPoolSize` if set. */
  poolSize?: number;
  options?: {
    maxPoolSize?: number;
    serverSelectionTimeoutMS?: number;
  };
}

/**
 * Normalise the two accepted config shapes into a concrete `{ uri, database }`
 * pair. Throws a clear, actionable error when neither shape provides a
 * connection target — far better than the opaque `Cannot read properties of
 * undefined (reading 'startsWith')` the Mongo driver throws on `new
 * MongoClient(undefined)`.
 */
export function resolveConnection(config: MongoDBConfig): { uri: string; database: string } {
  // Explicit uri + database wins.
  if (config.uri) {
    return {
      uri: config.uri,
      database: config.database ?? databaseFromUrl(config.url ?? config.uri) ?? 'kblabs',
    };
  }

  // Otherwise derive from a single `url` connection string.
  if (config.url) {
    const database = config.database ?? databaseFromUrl(config.url);
    if (!database) {
      throw new Error(
        '[adapters-mongodb] config.url has no database path. ' +
          'Use "mongodb://host:port/<database>" or set "database" explicitly.',
      );
    }
    return { uri: stripDatabaseFromUrl(config.url), database };
  }

  throw new Error(
    '[adapters-mongodb] missing connection config: provide either ' +
      '{ uri, database } or { url: "mongodb://host:port/database" }.',
  );
}

/** Extract the database name from the path segment of a Mongo connection URL. */
function databaseFromUrl(url: string): string | undefined {
  // mongodb://host:port/<db>?opts  →  <db>
  const match = url.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^/?]+)/);
  return match?.[1];
}

/** Drop the `/database` path segment so the URI can be passed to MongoClient. */
function stripDatabaseFromUrl(url: string): string {
  // Keep scheme + authority + any query string, drop the path.
  return url.replace(/^(mongodb(?:\+srv)?:\/\/[^/]+)\/[^?]*(\?.*)?$/, '$1$2');
}

const now = (): number => Date.now();

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
};

const likeEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ────────────────────────────────────────────────────────────────────────────
// Filter & update translation
// ────────────────────────────────────────────────────────────────────────────

const ALLOWED_FILTER_OPERATORS = new Set([
  '$eq',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$in',
  '$nin',
  '$exists',
  '$startsWith',
  '$contains',
  '$endsWith',
]);

const mapField = (key: string): string => (key === 'id' ? '_id' : key);

const TTL_COMPARISON_OPERATORS = new Set(['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']);

export const translateFilter = <T>(
  filter: DocumentFilter<T>,
  meta?: CollectionMeta,
): Filter<Document> => {
  const out: Record<string, unknown> = {};
  const extraAnd: Array<Record<string, unknown>> = [];

  for (const [rawKey, value] of Object.entries(filter)) {
    if (rawKey === '$and' || rawKey === '$or') {
      if (!Array.isArray(value)) {
        throw new TypeError(`[adapters-mongodb] Filter operator "${rawKey}" must be an array.`);
      }
      const arr = value as Array<DocumentFilter<T>>;
      if (arr.length === 0) {continue;}
      out[rawKey] = arr.map((sub) => translateFilter<T>(sub, meta));
      continue;
    }
    if (rawKey.startsWith('$')) {
      throw new Error(`[adapters-mongodb] Unsupported top-level filter operator "${rawKey}".`);
    }
    const key = mapField(rawKey);
    const isTtlField = meta?.ttlPath !== undefined && (meta.ttlPath === rawKey || meta.ttlPath === key);

    if (value === null || value === undefined) {
      out[key] = null;
      continue;
    }

    if (typeof value === 'object' && !Array.isArray(value)) {
      const valueTag = Object.prototype.toString.call(value);
      if (valueTag === '[object Date]' || valueTag === '[object RegExp]') {
        out[key] = value;
        continue;
      }
      const ops = value as Record<string, unknown>;
      const opKeys = Object.keys(ops);
      const hasOperator = opKeys.some((k) => k.startsWith('$'));
      if (hasOperator) {
        const { mongo, regexPatterns } = translateOperators(key, ops, isTtlField);
        if (Object.keys(mongo).length > 0) {
          out[key] = mongo;
        }
        if (regexPatterns.length === 1 && !('$regex' in mongo)) {
          if (out[key]) {
            (out[key] as Record<string, unknown>).$regex = regexPatterns[0];
          } else {
            out[key] = { $regex: regexPatterns[0] };
          }
        } else if (regexPatterns.length > 1) {
          for (const pattern of regexPatterns) {
            extraAnd.push({ [key]: { $regex: pattern } });
          }
        }
        continue;
      }
    }
    out[key] = isTtlField && typeof value === 'number' ? new Date(value) : value;
  }

  if (extraAnd.length > 0) {
    if (Array.isArray(out.$and)) {
      out.$and = [...out.$and, ...extraAnd];
    } else {
      out.$and = extraAnd;
    }
  }

  return out as Filter<Document>;
};

const translateOperators = (
  field: string,
  ops: Record<string, unknown>,
  isTtlField = false,
): { mongo: Record<string, unknown>; regexPatterns: string[] } => {
  const mongo: Record<string, unknown> = {};
  const regexPatterns: string[] = [];

  for (const [op, val] of Object.entries(ops)) {
    if (!ALLOWED_FILTER_OPERATORS.has(op)) {
      throw new Error(
        `[adapters-mongodb] Unsupported filter operator "${op}" on field "${field}".`,
      );
    }
    if (op === '$startsWith') {
      if (typeof val !== 'string') {
        throw new TypeError(`[adapters-mongodb] "$startsWith" on "${field}" must be a string.`);
      }
      regexPatterns.push(`^${likeEscape(val)}`);
    } else if (op === '$contains') {
      if (typeof val !== 'string') {
        throw new TypeError(`[adapters-mongodb] "$contains" on "${field}" must be a string.`);
      }
      regexPatterns.push(likeEscape(val));
    } else if (op === '$endsWith') {
      if (typeof val !== 'string') {
        throw new TypeError(`[adapters-mongodb] "$endsWith" on "${field}" must be a string.`);
      }
      regexPatterns.push(`${likeEscape(val)}$`);
    } else if (isTtlField && TTL_COMPARISON_OPERATORS.has(op) && typeof val === 'number') {
      mongo[op] = new Date(val);
    } else if (isTtlField && (op === '$in' || op === '$nin') && Array.isArray(val)) {
      mongo[op] = val.map((el) => (typeof el === 'number' ? new Date(el) : el));
    } else {
      mongo[op] = val;
    }
  }

  return { mongo, regexPatterns };
};

const applyTtlFilter = (
  filter: Filter<Document>,
  meta?: CollectionMeta,
): Filter<Document> => {
  if (!meta?.ttlPath || meta.ttlMs === undefined) {
    return filter;
  }
  const cutoff = new Date(now() - meta.ttlMs);
  const ttlClause: Record<string, unknown> = {
    $or: [
      { [meta.ttlPath]: { $exists: false } },
      { [meta.ttlPath]: null },
      { [meta.ttlPath]: { $gt: cutoff } },
    ],
  };
  if (Object.keys(filter).length === 0) {
    return ttlClause as Filter<Document>;
  }
  return { $and: [filter, ttlClause] } as Filter<Document>;
};

const translateProjection = <T, P>(p?: ProjectOpts<T, P>['project']): Record<string, 0 | 1> | undefined => {
  if (!p) {return undefined;}
  const out: Record<string, 0 | 1> = {};
  for (const [k, v] of Object.entries(p as Record<string, 0 | 1>)) {
    out[mapField(k)] = v;
  }
  return out;
};

const translateSort = (sort?: Record<string, 1 | -1>): Sort | undefined => {
  if (!sort) {return undefined;}
  const out: Record<string, 1 | -1> = {};
  for (const [k, v] of Object.entries(sort)) {out[mapField(k)] = v;}
  return out as Sort;
};

/**
 * Build the `$set` / `$inc` / `$unset` payload, mapping `id`→`_id`,
 * adding `updatedAt`, and (for upsert paths) seeding `createdAt`.
 */
const buildUpdate = <T>(
  update: DocumentUpdate<T>,
  options: { upsert?: boolean } = {},
  meta?: CollectionMeta,
): UpdateFilter<Document> => {
  const $set: Record<string, unknown> = { updatedAt: now() };
  const $unset: Record<string, 1 | true> = {};
  const $inc: Record<string, number> = {};
  const $setOnInsert: Record<string, unknown> = {};

  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      $set[k] = v;
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      $unset[k] = 1;
    }
  }
  if (update.$inc) {
    for (const [k, n] of Object.entries(update.$inc)) {
      if (k === 'id' || k === 'createdAt' || k === 'updatedAt') {continue;}
      $inc[k] = n as number;
    }
  }
  if (options.upsert) {
    $setOnInsert._id = randomUUID();
    $setOnInsert.createdAt = now();
  }

  const out: UpdateFilter<Document> = {};
  if (Object.keys($set).length > 0) {
    (out as Record<string, unknown>).$set = toMongoBody($set, meta);
  }
  if (Object.keys($unset).length > 0) {(out as Record<string, unknown>).$unset = $unset;}
  if (Object.keys($inc).length > 0) {(out as Record<string, unknown>).$inc = $inc;}
  if (Object.keys($setOnInsert).length > 0) {(out as Record<string, unknown>).$setOnInsert = $setOnInsert;}
  return out;
};

const fromMongo = <T extends BaseDocument>(doc: Document | null, meta?: CollectionMeta): T | null => {
  if (!doc) {return null;}
  const { _id, ...rest } = doc as { _id: unknown } & Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest, id: _id as string };
  // TTL field stored as Date → expose as Unix-ms number per contract.
  if (meta?.ttlPath && out[meta.ttlPath] instanceof Date) {
    out[meta.ttlPath] = (out[meta.ttlPath] as Date).getTime();
  }
  return out as T;
};

const toMongoBody = (
  body: Record<string, unknown>,
  meta?: CollectionMeta,
): Record<string, unknown> => {
  if (!meta?.ttlPath) {return body;}
  const v = body[meta.ttlPath];
  if (typeof v === 'number') {
    return { ...body, [meta.ttlPath]: new Date(v) };
  }
  return body;
};

// ────────────────────────────────────────────────────────────────────────────
// Adapter
// ────────────────────────────────────────────────────────────────────────────

export class MongoDBAdapter implements IDocumentDatabase {
  private readonly client: MongoClient;
  private readonly db: Db;
  private readonly meta = new Map<string, CollectionMeta>();
  private metaLoaded: Promise<void> | null = null;
  private closed = false;

  constructor(private config: MongoDBConfig) {
    const { uri, database } = resolveConnection(config);
    this.client = new MongoClient(uri, {
      maxPoolSize: config.options?.maxPoolSize ?? config.poolSize ?? 10,
      serverSelectionTimeoutMS: config.options?.serverSelectionTimeoutMS ?? 30_000,
    });
    this.db = this.client.db(database);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────────────────────

  private async ensureConnected(): Promise<void> {
    if (this.closed) {throw new Error('Document database is closed');}
    await this.client.connect();
    if (!this.metaLoaded) {
      this.metaLoaded = (async () => {
        try {
          const docs = await this.db.collection<MetaDoc>(META_COLLECTION).find({}).toArray();
          for (const d of docs) {
            this.meta.set(d._id, { ttlPath: d.ttlPath, ttlMs: d.ttlMs });
          }
        } catch (err) {
          this.metaLoaded = null;
          throw err;
        }
      })();
    }
    await this.metaLoaded;
  }

  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    const start = Date.now();
    try {
      await this.client.db('admin').command({ ping: 1 });
      return { ok: true, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, latencyMs: Date.now() - start };
    }
  }

  async close(opts?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.closed) {return;}
    this.closed = true;
    const drainTimeoutMs = opts?.drainTimeoutMs ?? 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      // The Mongo driver supports a `force` option; we deliberately wait
      // for in-flight ops to finish (up to the caller-provided timeout).
      await Promise.race([
        this.client.close(false),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, drainTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timedOut) {
        await this.client.close(true);
      }
    } catch {
      /* swallow — already-closed or transport error at shutdown */
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Dispose alias for {@link close}.
   */
  async dispose(): Promise<void> {
    return this.close();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Schema
  // ──────────────────────────────────────────────────────────────────────────

  async ensureCollection(name: string, opts?: EnsureCollectionOpts): Promise<void> {
    await this.ensureConnected();
    validateObsoleteIndexes(opts?.indexes, opts?.obsoleteIndexes);

    // Idempotent collection creation.
    const existing = await this.db.listCollections({ name }).toArray();
    if (existing.length === 0) {
      try {
        await this.db.createCollection(name);
      } catch {
        // Race: another process beat us to it. Safe to ignore.
      }
    }

    const existingMeta = this.meta.get(name);
    let ttlPath = existingMeta?.ttlPath;
    let ttlMs = existingMeta?.ttlMs;
    const indexSpecs: IndexSpecification[] = [];

    for (const idx of opts?.indexes ?? []) {
      indexSpecs.push(this.translateIndexSpec(idx));
      if (idx.ttl !== undefined) {
        if (Array.isArray(idx.path)) {
          throw new Error('TTL indexes do not support composite paths');
        }
        if (typeof idx.ttl !== 'number' || !Number.isFinite(idx.ttl) || idx.ttl < 0) {
          throw new RangeError(`[adapters-mongodb] TTL must be a finite number >= 0, got ${String(idx.ttl)}`);
        }
        ttlPath = idx.path;
        ttlMs = idx.ttl;
      }
    }

    if (indexSpecs.length > 0) {
      const col = this.db.collection(name);
      // Convert to the shape `createIndexes` expects.
      const descriptors = (opts?.indexes ?? []).map((idx) => ({
        key: this.indexKey(idx),
        name: this.indexName(idx),
        ...(idx.unique ? { unique: true } : {}),
        ...(idx.sparse ? { sparse: true } : {}),
        // ttl: 0 keeps expireAfterSeconds: 0 ("expire at field Date").
        // Sub-second positive TTL rounds up to 1s instead of truncating to 0.
        ...(idx.ttl !== undefined
          ? { expireAfterSeconds: idx.ttl === 0 ? 0 : Math.ceil(idx.ttl / 1000) }
          : {}),
      }));
      try {
        await col.createIndexes(descriptors);
      } catch (err) {
        // `createIndexes` is idempotent on identical specs; if a definition
        // changed (e.g. unique flag flip) the driver throws. Re-throwing
        // here is correct — the operator has to migrate manually.
        throw err;
      }
    }

    if (opts?.obsoleteIndexes && opts.obsoleteIndexes.length > 0) {
      await this.pruneObsoleteIndexes(name, opts.obsoleteIndexes);
    }

    await this.db.collection<MetaDoc>(META_COLLECTION).updateOne(
      { _id: name },
      { $set: { _id: name, ttlPath: ttlPath ?? undefined, ttlMs: ttlMs ?? undefined } },
      { upsert: true },
    );
    this.meta.set(name, { ttlPath, ttlMs });
  }

  private async pruneObsoleteIndexes(collection: string, obsoleteIndexes: readonly IndexSpec[]): Promise<void> {
    const col = this.db.collection(collection);
    if (typeof col.listIndexes !== 'function' || typeof col.dropIndex !== 'function') {
      return;
    }
    const existing = await col.listIndexes().toArray();
    for (const idx of obsoleteIndexes) {
      const targetName = this.indexName(idx);
      const targetKeys = Object.entries(this.indexKey(idx));
      const matched = existing.find((candidate) => {
        if (candidate.name !== targetName || candidate.name === '_id_') {
          return false;
        }
        if (
          candidate.unique ||
          candidate.sparse ||
          candidate.expireAfterSeconds !== undefined ||
          candidate.partialFilterExpression !== undefined ||
          candidate.collation !== undefined ||
          candidate.hidden === true ||
          candidate.wildcardProjection !== undefined
        ) {
          return false;
        }
        const candKeys = Object.entries((candidate.key ?? {}) as Record<string, unknown>);
        return (
          candKeys.length === targetKeys.length &&
          candKeys.every(([k, v], i) => k === targetKeys[i]![0] && v === targetKeys[i]![1])
        );
      });
      if (!matched?.name) {
        continue;
      }
      try {
        await col.dropIndex(matched.name);
      } catch (err) {
        const mongoErr = err as { code?: unknown; codeName?: unknown };
        if (mongoErr?.code === 27 || mongoErr?.codeName === 'IndexNotFound') {
          continue;
        }
        throw err;
      }
    }
  }

  private indexKey(idx: IndexSpec): Record<string, 1> {
    const paths = Array.isArray(idx.path) ? idx.path : [idx.path];
    const out: Record<string, 1> = {};
    for (const p of paths) {out[mapField(p)] = 1;}
    return out;
  }

  private indexName(idx: IndexSpec): string {
    const paths = Array.isArray(idx.path) ? idx.path : [idx.path];
    const flat = paths.map((p) => p.replace(/\./g, '_')).join('__');
    return `idx_${flat}${idx.unique ? '__u' : ''}${idx.ttl !== undefined ? '__ttl' : ''}`;
  }

  private translateIndexSpec(idx: IndexSpec): IndexSpecification {
    return ({
      key: this.indexKey(idx),
      name: this.indexName(idx),
    } as unknown) as IndexSpecification;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Reads
  // ──────────────────────────────────────────────────────────────────────────

  async find<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: FindOptions & ProjectOpts<T, P> & SignalOpts,
  ): Promise<P[]> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const col = this.db.collection(collection);
    let cursor = col.find(applyTtlFilter(translateFilter<T>(filter, meta), meta));
    const proj = translateProjection<T, P>(options?.project);
    if (proj) {cursor = cursor.project(proj);}
    if (options?.sort) {cursor = cursor.sort(translateSort(options.sort) as Sort);}
    if (options?.skip !== undefined) {cursor = cursor.skip(options.skip);}
    if (options?.limit !== undefined) {cursor = cursor.limit(options.limit);}
    const docs = await cursor.toArray();
    return docs.map((d) => fromMongo<T>(d, meta) as unknown as P);
  }

  async *findStream<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: FindOptions & ProjectOpts<T, P> & SignalOpts & { batchSize?: number },
  ): AsyncIterable<P> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const col = this.db.collection(collection);
    let cursor = col.find(applyTtlFilter(translateFilter<T>(filter, meta), meta));
    const proj = translateProjection<T, P>(options?.project);
    if (proj) {cursor = cursor.project(proj);}
    if (options?.sort) {cursor = cursor.sort(translateSort(options.sort) as Sort);}
    if (options?.skip !== undefined) {cursor = cursor.skip(options.skip);}
    if (options?.limit !== undefined) {cursor = cursor.limit(options.limit);}
    if (options?.batchSize) {cursor = cursor.batchSize(options.batchSize);}
    try {
      for await (const doc of cursor) {
        if (options?.signal?.aborted) {break;}
        yield fromMongo<T>(doc, meta) as unknown as P;
      }
    } finally {
      await cursor.close().catch(() => {/* ignore */});
    }
  }

  async findById<T extends BaseDocument>(
    collection: string,
    id: string,
    options?: SignalOpts,
  ): Promise<T | null> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const doc = await this.db
      .collection(collection)
      .findOne(applyTtlFilter(({ _id: id } as unknown) as Filter<Document>, meta));
    return fromMongo<T>(doc, meta);
  }

  async count<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: SignalOpts,
  ): Promise<number> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    return this.db
      .collection(collection)
      .countDocuments(applyTtlFilter(translateFilter<T>(filter, meta), meta));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Writes
  // ──────────────────────────────────────────────────────────────────────────

  async insertOne<T extends BaseDocument>(
    collection: string,
    doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
    options?: SignalOpts,
  ): Promise<T> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const ts = now();
    const id = randomUUID();
    const body = toMongoBody({ ...(doc as Record<string, unknown>) }, meta);
    await this.db.collection(collection).insertOne(({
      _id: id,
      ...body,
      createdAt: ts,
      updatedAt: ts,
    }) as never);
    return { ...(doc as object), id, createdAt: ts, updatedAt: ts } as T;
  }

  async insertMany<T extends BaseDocument>(
    collection: string,
    docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
    options?: SignalOpts,
  ): Promise<T[]> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    if (docs.length === 0) {return [];}
    return this.runAtomic(async (session) => {
      const meta = this.meta.get(collection);
      const ts = now();
      const records = docs.map((d) => ({
        _id: randomUUID(),
        ...toMongoBody({ ...(d as Record<string, unknown>) }, meta),
        createdAt: ts,
        updatedAt: ts,
      }));
      await this.db.collection(collection).insertMany(records as never[], { session, ordered: true });
      return records.map((r) => fromMongo<T>(r as Document, meta) as T);
    });
  }

  async updateOne<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts & { upsert?: boolean },
  ): Promise<T | null> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const doc = await this.db.collection(collection).findOneAndUpdate(
      translateFilter<T>(filter, meta),
      buildUpdate<T>(update, { upsert: options?.upsert }, meta),
      { upsert: options?.upsert ?? false, returnDocument: 'after' },
    );
    return fromMongo<T>(doc as Document | null, meta);
  }

  async updateMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<number> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const result = await this.db
      .collection(collection)
      .updateMany(translateFilter<T>(filter, meta), buildUpdate<T>(update, {}, meta));
    return result.matchedCount;
  }

  async updateById<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
    options?: SignalOpts,
  ): Promise<T | null> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const doc = await this.db.collection(collection).findOneAndUpdate(
      ({ _id: id } as unknown) as Filter<Document>,
      buildUpdate<T>(update, {}, meta),
      { returnDocument: 'after' },
    );
    return fromMongo<T>(doc as Document | null, meta);
  }

  async deleteMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: SignalOpts,
  ): Promise<number> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const meta = this.meta.get(collection);
    const result = await this.db
      .collection(collection)
      .deleteMany(translateFilter<T>(filter, meta));
    return result.deletedCount;
  }

  async deleteById(collection: string, id: string, options?: SignalOpts): Promise<boolean> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    const result = await this.db
      .collection(collection)
      .deleteOne(({ _id: id } as unknown) as Filter<Document>);
    return result.deletedCount > 0;
  }

  async bulkWrite<T extends BaseDocument>(
    collection: string,
    ops: Array<BulkOp<T>>,
    options?: SignalOpts,
  ): Promise<BulkResult> {
    await this.ensureConnected();
    throwIfAborted(options?.signal);
    if (ops.length === 0) {return { inserted: 0, updated: 0, deleted: 0 };}
    return this.runAtomic(async (session) => {
      const meta = this.meta.get(collection);
      const ts = now();
      const mongoOps = ops.map((op): AnyBulkWriteOperation<Document> => {
        if (op.type === 'insert') {
          return {
            insertOne: {
              document: {
                _id: randomUUID(),
                ...toMongoBody({ ...(op.doc as Record<string, unknown>) }, meta),
                createdAt: ts,
                updatedAt: ts,
              } as never,
            },
          };
        }
        if (op.type === 'update') {
          return {
            updateOne: {
              filter: translateFilter<T>(op.filter, meta),
              update: buildUpdate<T>(op.update, { upsert: op.upsert }, meta),
              upsert: op.upsert ?? false,
            },
          };
        }
        return {
          deleteMany: { filter: translateFilter<T>(op.filter, meta) },
        };
      });
      const result = await this.db
        .collection<Document>(collection)
        .bulkWrite(mongoOps, { session, ordered: true });
      return {
        inserted: result.insertedCount,
        updated: result.modifiedCount + result.upsertedCount,
        deleted: result.deletedCount,
      };
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Transactions
  // ──────────────────────────────────────────────────────────────────────────

  async transaction<R>(fn: (tx: IDocumentTransaction) => Promise<R>): Promise<R> {
    await this.ensureConnected();
    const session = this.client.startSession();
    try {
      let result!: R;
      await session.withTransaction(async () => {
        result = await fn(this.makeTxFacade(session));
      });
      return result;
    } finally {
      await session.endSession();
    }
  }

  /**
   * Run an operation inside an ambient transaction if one exists; otherwise
   * open and commit a fresh one. Used by `insertMany` and `bulkWrite` for
   * all-or-nothing semantics.
   */
  private async runAtomic<R>(
    fn: (session: ClientSession | undefined) => Promise<R>,
  ): Promise<R> {
    // We have no way to detect an ambient session from the caller; for
    // single-op atomicity Mongo's bulk operations are already transactional
    // on a replica set when given a session. Open a one-shot session.
    const session = this.client.startSession();
    try {
      let out!: R;
      await session.withTransaction(async () => {
        out = await fn(session);
      });
      return out;
    } finally {
      await session.endSession();
    }
  }

  private makeTxFacade(session: ClientSession): IDocumentTransaction {
    const { db, meta: collectionMeta } = this;
    return {
      async find<T extends BaseDocument, P = T>(
        collection: string,
        filter: DocumentFilter<T>,
        options?: FindOptions & ProjectOpts<T, P> & SignalOpts,
      ): Promise<P[]> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        let cursor = db
          .collection(collection)
          .find(applyTtlFilter(translateFilter<T>(filter, meta), meta), { session });
        const proj = translateProjection<T, P>(options?.project);
        if (proj) {cursor = cursor.project(proj);}
        if (options?.sort) {cursor = cursor.sort(translateSort(options.sort) as Sort);}
        if (options?.skip !== undefined) {cursor = cursor.skip(options.skip);}
        if (options?.limit !== undefined) {cursor = cursor.limit(options.limit);}
        const docs = await cursor.toArray();
        return docs.map((d) => fromMongo<T>(d, meta) as unknown as P);
      },
      async findById<T extends BaseDocument>(
        collection: string,
        id: string,
        options?: SignalOpts,
      ): Promise<T | null> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const doc = await db
          .collection(collection)
          .findOne(applyTtlFilter(({ _id: id } as unknown) as Filter<Document>, meta), { session });
        return fromMongo<T>(doc, meta);
      },
      async count<T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        options?: SignalOpts,
      ): Promise<number> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        return db
          .collection(collection)
          .countDocuments(applyTtlFilter(translateFilter<T>(filter, meta), meta), { session });
      },
      async insertOne<T extends BaseDocument>(
        collection: string,
        doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
        options?: SignalOpts,
      ): Promise<T> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const ts = now();
        const id = randomUUID();
        const body = toMongoBody({ ...(doc as Record<string, unknown>) }, meta);
        await db.collection(collection).insertOne(
          { _id: id, ...body, createdAt: ts, updatedAt: ts } as never,
          { session },
        );
        return { ...(doc as object), id, createdAt: ts, updatedAt: ts } as T;
      },
      async insertMany<T extends BaseDocument>(
        collection: string,
        docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
        options?: SignalOpts,
      ): Promise<T[]> {
        throwIfAborted(options?.signal);
        if (docs.length === 0) {return [];}
        const meta = collectionMeta.get(collection);
        const ts = now();
        const records = docs.map((d) => ({
          _id: randomUUID(),
          ...toMongoBody({ ...(d as Record<string, unknown>) }, meta),
          createdAt: ts,
          updatedAt: ts,
        }));
        await db.collection(collection).insertMany(records as never[], { session, ordered: true });
        return records.map((r) => fromMongo<T>(r as Document, meta) as T);
      },
      async updateOne<T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        update: DocumentUpdate<T>,
        options?: SignalOpts & { upsert?: boolean },
      ): Promise<T | null> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const doc = await db.collection(collection).findOneAndUpdate(
          translateFilter<T>(filter, meta),
          buildUpdate<T>(update, { upsert: options?.upsert }, meta),
          { session, upsert: options?.upsert ?? false, returnDocument: 'after' },
        );
        return fromMongo<T>(doc as Document | null, meta);
      },
      async updateMany<T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        update: DocumentUpdate<T>,
        options?: SignalOpts,
      ): Promise<number> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const result = await db
          .collection(collection)
          .updateMany(translateFilter<T>(filter, meta), buildUpdate<T>(update, {}, meta), { session });
        return result.matchedCount;
      },
      async updateById<T extends BaseDocument>(
        collection: string,
        id: string,
        update: DocumentUpdate<T>,
        options?: SignalOpts,
      ): Promise<T | null> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const doc = await db.collection(collection).findOneAndUpdate(
          ({ _id: id } as unknown) as Filter<Document>,
          buildUpdate<T>(update, {}, meta),
          { session, returnDocument: 'after' },
        );
        return fromMongo<T>(doc as Document | null, meta);
      },
      async deleteMany<T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        options?: SignalOpts,
      ): Promise<number> {
        throwIfAborted(options?.signal);
        const meta = collectionMeta.get(collection);
        const result = await db
          .collection(collection)
          .deleteMany(translateFilter<T>(filter, meta), { session });
        return result.deletedCount;
      },
      async deleteById(collection: string, id: string, options?: SignalOpts): Promise<boolean> {
        throwIfAborted(options?.signal);
        const result = await db
          .collection(collection)
          .deleteOne(({ _id: id } as unknown) as Filter<Document>, { session });
        return result.deletedCount > 0;
      },
    };
  }
}

/**
 * Factory used by the platform when loading via the adapter manifest.
 */
export function createAdapter(config: MongoDBConfig): MongoDBAdapter {
  return new MongoDBAdapter(config);
}

export default createAdapter;

// Minimal Document type alias for translateFilter return — we deliberately
// don't import Mongo's `Document` as a value to avoid runtime weight.
type Document = Record<string, unknown>;
