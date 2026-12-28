/**
 * @module @kb-labs/adapters-qdrant
 * Qdrant adapter implementing IVectorStore interface.
 *
 * All Qdrant client calls that touch the network are wrapped with
 * exponential-backoff retry logic ({@link withRetry}) so transient failures
 * (ECONNREFUSED, ETIMEDOUT, HTTP 503, etc.) are retried. Exhausted operations
 * fail with a catalogued adapter error.
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-qdrant';
 *
 * const vectorStore = createAdapter({
 *   url: 'http://localhost:6333',
 *   apiKey: process.env.QDRANT_API_KEY,
 *   collectionName: 'my-collection',
 *   dimension: 1536,
 * });
 *
 * await vectorStore.upsert([
 *   { id: '1', vector: [...], metadata: { text: 'hello' } },
 * ]);
 *
 * const results = await vectorStore.search([...], 10);
 * ```
 */

import { QdrantClient } from "@qdrant/js-client-rest";
import type {
  IVectorStore,
  VectorRecord,
  VectorSearchResult,
  VectorFilter,
} from "@kb-labs/sdk/adapters";
import { AdapterOperationError } from "@kb-labs/sdk";

// Re-export manifest
export { manifest } from "./manifest.js";
// Re-export retry utilities so callers can customise if needed
export { withRetry, isTransientError } from "./retry.js";
export type { RetryOptions } from "./retry.js";

import { createHash } from "node:crypto";
import { withRetry, type RetryOptions } from "./retry.js";

/**
 * Configuration for Qdrant vector store adapter.
 */
export interface QdrantVectorStoreConfig {
  /** Qdrant server URL (e.g., 'http://localhost:6333') */
  url: string;
  /** API key for authentication (optional) */
  apiKey?: string;
  /** Collection name (default: 'kb-vectors') */
  collectionName?: string;
  /** Vector dimension (default: 1536, for OpenAI text-embedding-3-small) */
  dimension?: number;
  /** Request timeout in ms (default: 30000) */
  timeout?: number;
  /** Whether upsert/delete wait for indexing to complete (default: true) */
  wait?: boolean;
  /** Maximum records returned by query() scroll pagination (default: 10000) */
  queryMaxResults?: number;
  /** Page size used by query() scroll pagination (default: 256) */
  queryPageSize?: number;
  /**
   * Retry configuration applied to every Qdrant client call.
   * Transient errors (ECONNREFUSED, ETIMEDOUT, HTTP 503 / 429 / 502 / 504)
   * are retried automatically with bounded-jitter exponential back-off.
   *
   * Set `maxAttempts: 1` to disable retries entirely.
   */
  retry?: RetryOptions;
}

const MAX_INITIALIZED_COLLECTIONS = 256;
const MAX_COLLECTION_NAME_LENGTH = 255;
const VALID_NAMESPACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const UPSERT_BATCH_SIZE = 100;
const DELETE_BATCH_SIZE = 500;
const GET_BATCH_SIZE = 500;
const DEFAULT_QUERY_PAGE_SIZE = 256;
const DEFAULT_QUERY_MAX_RESULTS = 10_000;

function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const typed = error as {
    status?: number;
    statusCode?: number;
    response?: { status?: number };
    message?: string;
  };
  const status = typed.status ?? typed.statusCode ?? typed.response?.status;
  return (
    status === 409 ||
    (typeof typed.message === "string" && /already exists/i.test(typed.message))
  );
}

/**
 * Convert a string to a deterministic UUID v4-like format.
 * Qdrant requires point IDs to be either unsigned integers or UUIDs.
 */
function stringToUUID(str: string): string {
  const hash = createHash("sha256").update(str).digest();
  // Format as UUID v4 (8-4-4-4-12 hex digits)
  return [
    hash.slice(0, 4).toString("hex"),
    hash.slice(4, 6).toString("hex"),
    hash.slice(6, 8).toString("hex"),
    hash.slice(8, 10).toString("hex"),
    hash.slice(10, 16).toString("hex"),
  ].join("-");
}

/**
 * Qdrant point IDs must be UUID/uint, so `stringToUUID` hashes the caller's id
 * one-way. To honour the round-trip contract (search returns the SAME id space
 * the caller upserted), we stash the original id in the payload under this
 * reserved key and restore it on read — otherwise consumers that correlate
 * results by id (e.g. fusing vector hits back to their source records) silently
 * drop every vector result.
 */
const ORIGINAL_ID_KEY = "__kb_id";

type QdrantPoint = { id: string | number; payload?: Record<string, unknown> | null };

/** The caller's original id (from payload), falling back to the raw point id. */
function readOriginalId(point: QdrantPoint): string {
  const orig = point.payload?.[ORIGINAL_ID_KEY];
  return typeof orig === "string" ? orig : String(point.id);
}

/** Returned metadata without the reserved id key. */
function stripReservedId(
  payload?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!payload) {
    return undefined;
  }
  const { [ORIGINAL_ID_KEY]: _omit, ...rest } = payload;
  return rest;
}

/**
 * Default retry options used for all Qdrant client calls.
 *
 * Strategy: up to 4 attempts, full-jitter exponential back-off starting at
 * 200 ms, capped at 10 s.  That gives worst-case wait of ~10 s before the
 * final attempt, which comfortably covers a Qdrant cold-start or a brief
 * 503 during a rolling restart.
 */
const DEFAULT_RETRY_OPTIONS: Required<
  Pick<RetryOptions, "maxAttempts" | "baseDelayMs" | "maxDelayMs">
> = {
  maxAttempts: 4,
  baseDelayMs: 200,
  maxDelayMs: 10_000,
};

/**
 * Qdrant implementation of IVectorStore interface.
 *
 * All network-facing operations (`search`, `upsert`, `delete`, `scroll`,
 * `retrieve`, `getCollections`, `createCollection`, `getCollection`) are
 * wrapped with {@link withRetry} to transparently handle transient errors.
 */
export class QdrantVectorStore implements IVectorStore {
  private client: QdrantClient;
  private collectionName: string;
  private dimension: number;
  /** Bounded LRU cache of collections already ensured to exist, by resolved collection name. */
  private initializedCollections = new Set<string>();
  /** Per-collection single-flight initialization promises. */
  private initializingCollections = new Map<string, Promise<void>>();
  private url: string;
  private retryOptions: RetryOptions;
  private readonly wait: boolean;
  private readonly queryMaxResults: number;
  private readonly queryPageSize: number;

  constructor(config: QdrantVectorStoreConfig) {
    this.url = config.url;
    this.client = new QdrantClient({
      url: config.url,
      apiKey: config.apiKey,
      timeout: config.timeout ?? 30000,
      checkCompatibility: false,
    });
    this.collectionName = config.collectionName ?? "kb-vectors";
    this.dimension = config.dimension ?? 1536;
    this.wait = config.wait ?? true;
    this.queryMaxResults = config.queryMaxResults ?? DEFAULT_QUERY_MAX_RESULTS;
    this.queryPageSize = config.queryPageSize ?? DEFAULT_QUERY_PAGE_SIZE;
    // Merge caller-supplied retry options over the defaults
    this.retryOptions = { ...DEFAULT_RETRY_OPTIONS, ...config.retry };
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private markCollectionInitialized(collection: string): void {
    // Refresh insertion order for LRU eviction.
    if (this.initializedCollections.has(collection)) {
      this.initializedCollections.delete(collection);
    } else if (this.initializedCollections.size >= MAX_INITIALIZED_COLLECTIONS) {
      const oldest = this.initializedCollections.values().next().value;
      if (oldest !== undefined) {
        this.initializedCollections.delete(oldest);
      }
    }
    this.initializedCollections.add(collection);
  }

  /**
   * Resolve and validate the physical Qdrant collection for a namespace.
   *
   * Namespaces map to separate collections (physical isolation): the default
   * namespace uses the base collection, a named namespace appends `__<ns>`.
   * Validates characters and forbids `__` to prevent namespace collisions.
   */
  private collectionFor(namespace?: string): string {
    if (namespace === undefined) {
      return this.collectionName;
    }
    if (
      namespace.length === 0 ||
      namespace.includes("__") ||
      !VALID_NAMESPACE_RE.test(namespace)
    ) {
      throw new Error(
        `Invalid Qdrant namespace '${namespace}'. Use alphanumeric characters, '.', '-', or '_' without '__'.`,
      );
    }
    const resolved = `${this.collectionName}__${namespace}`;
    if (resolved.length > MAX_COLLECTION_NAME_LENGTH) {
      throw new Error(
        `Resolved Qdrant collection name '${resolved}' exceeds ${MAX_COLLECTION_NAME_LENGTH} characters.`,
      );
    }
    return resolved;
  }

  /**
   * Ensure a collection exists with correct configuration using a per-collection
   * single-flight promise. Prefers `collectionExists()` over cluster-wide
   * `getCollections()` and treats HTTP 409 on `createCollection` idempotently.
   */
  private async ensureCollection(collection: string): Promise<void> {
    if (this.initializedCollections.has(collection)) {
      this.markCollectionInitialized(collection);
      return;
    }

    const inFlight = this.initializingCollections.get(collection);
    if (inFlight) {
      await inFlight;
      return;
    }

    const initPromise = (async () => {
      try {
        let exists: boolean;
        if (typeof this.client.collectionExists === "function") {
          const res = await withRetry(
            () => this.client.collectionExists(collection),
            this.retryOptions,
          );
          exists = res.exists;
        } else {
          const collections = await withRetry(
            () => this.client.getCollections(),
            this.retryOptions,
          );
          exists = collections.collections.some((c) => c.name === collection);
        }

        if (!exists) {
          try {
            await withRetry(
              () =>
                this.client.createCollection(collection, {
                  vectors: {
                    size: this.dimension,
                    distance: "Cosine",
                  },
                }),
              this.retryOptions,
            );
          } catch (createError) {
            if (!isConflictError(createError)) {
              throw createError;
            }
          }
        }

        this.markCollectionInitialized(collection);
      } catch (error) {
        throw new AdapterOperationError(
          "vectorStore",
          "initialize",
          `Failed to initialize Qdrant collection '${collection}'.`,
          error,
        );
      } finally {
        this.initializingCollections.delete(collection);
      }
    })();

    this.initializingCollections.set(collection, initPromise);
    await initPromise;
  }

  // ---------------------------------------------------------------------------
  // IVectorStore — required methods
  // ---------------------------------------------------------------------------

  /**
   * Search for the nearest vectors.
   *
   * Uses {@link convertFilter} so all 8 operators (`eq`, `ne`, `gt`, `gte`,
   * `lt`, `lte`, `in`, `nin`) and dot-notation field names work identically
   * across `search()` and `query()`.
   */
  async search(
    query: number[],
    limit: number,
    filter?: VectorFilter,
    namespace?: string,
  ): Promise<VectorSearchResult[]> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    const qdrantFilter = filter ? this.convertFilter(filter) : undefined;

    const searchParams = {
      vector: query,
      limit,
      filter: qdrantFilter,
      with_payload: true,
    } as const;

    const response = await withRetry(
      () => this.client.search(collection, searchParams),
      this.retryOptions,
    );

    return response.map((point) => ({
      id: readOriginalId(point),
      score: point.score,
      metadata: stripReservedId(point.payload),
    }));
  }

  /**
   * Upsert vectors in batches with per-call adaptive parallel processing.
   *
   * Each individual `this.client.upsert()` call is wrapped with
   * {@link withRetry}. Adaptive concurrency state is scoped to each call so
   * concurrent `upsert()` invocations never race on shared mutable fields.
   */
  async upsert(vectors: VectorRecord[], namespace?: string): Promise<void> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    if (vectors.length === 0) {
      return;
    }

    const points = vectors.map((record) => ({
      id: stringToUUID(record.id),
      vector: record.vector,
      // Preserve the caller's id so reads can round-trip it (Qdrant point ids
      // are the one-way UUID hash and can't be reversed).
      payload: { ...(record.metadata ?? {}), [ORIGINAL_ID_KEY]: record.id },
    }));

    type QdrantUpsertPoint = {
      id: string;
      vector: number[];
      payload: Record<string, unknown>;
    };
    const batches: QdrantUpsertPoint[][] = [];
    for (let i = 0; i < points.length; i += UPSERT_BATCH_SIZE) {
      batches.push(points.slice(i, i + UPSERT_BATCH_SIZE) as QdrantUpsertPoint[]);
    }

    // Per-call adaptive concurrency state.
    let concurrency = 3;
    let consecutiveErrors = 0;
    let consecutiveSuccesses = 0;

    let batchIndex = 0;
    while (batchIndex < batches.length) {
      const currentConcurrency = Math.min(
        concurrency,
        batches.length - batchIndex,
      );
      const batchGroup = batches.slice(
        batchIndex,
        batchIndex + currentConcurrency,
      );

      const batchPromises = batchGroup.map(async (batch) => {
        try {
          await withRetry(
            () =>
              this.client.upsert(collection, {
                wait: this.wait,
                points: batch,
              }),
            this.retryOptions,
          );

          consecutiveErrors = 0;
          consecutiveSuccesses++;
          if (consecutiveSuccesses >= 5 && concurrency < 10) {
            concurrency++;
            consecutiveSuccesses = 0;
          }
        } catch (error) {
          consecutiveSuccesses = 0;
          consecutiveErrors++;
          if (consecutiveErrors >= 2 && concurrency > 1) {
            concurrency = Math.max(1, Math.floor(concurrency / 2));
            consecutiveErrors = 0;
          }

          throw error;
        }
      });

      try {
        await Promise.all(batchPromises);
        batchIndex += batchGroup.length;
      } catch (error) {
        throw new AdapterOperationError(
          "vectorStore",
          "upsert",
          "Qdrant rejected a vector upsert after the configured retry policy was exhausted.",
          error,
        );
      }
    }
  }

  /**
   * Delete vectors by ID in bounded batches.
   *
   * The underlying `this.client.delete()` calls are wrapped with
   * {@link withRetry}.
   */
  async delete(ids: string[], namespace?: string): Promise<void> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    if (ids.length === 0) {
      return;
    }

    const uuids = ids.map(stringToUUID);

    for (let i = 0; i < uuids.length; i += DELETE_BATCH_SIZE) {
      const batch = uuids.slice(i, i + DELETE_BATCH_SIZE);
      await withRetry(
        () =>
          this.client.delete(collection, {
            wait: this.wait,
            points: batch,
          }),
        this.retryOptions,
      );
    }
  }

  /**
   * Return the total number of vectors in the collection.
   *
   * The underlying `this.client.getCollection()` call is wrapped with
   * {@link withRetry}.
   */
  async count(namespace?: string): Promise<number> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    const info = await withRetry(
      () => this.client.getCollection(collection),
      this.retryOptions,
    );
    return info.points_count ?? 0;
  }

  // ---------------------------------------------------------------------------
  // IVectorStore — optional methods
  // ---------------------------------------------------------------------------

  /**
   * Get vectors by IDs in bounded batches.
   *
   * The underlying `this.client.retrieve()` calls are wrapped with
   * {@link withRetry}.
   */
  async get(ids: string[], namespace?: string): Promise<VectorRecord[]> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    if (ids.length === 0) {
      return [];
    }

    const uuids = ids.map((id) => stringToUUID(id));
    const results: VectorRecord[] = [];

    for (let i = 0; i < uuids.length; i += GET_BATCH_SIZE) {
      const batch = uuids.slice(i, i + GET_BATCH_SIZE);
      const response = await withRetry(
        () =>
          this.client.retrieve(collection, {
            ids: batch,
            with_vector: true,
            with_payload: true,
          }),
        this.retryOptions,
      );

      for (const point of response) {
        results.push({
          id: readOriginalId(point),
          vector: point.vector as number[],
          metadata: stripReservedId(point.payload),
        });
      }
    }

    return results;
  }

  /**
   * Query vectors by metadata filter using scroll/offset pagination.
   *
   * Pages with `queryPageSize` (default: 256) until `next_page_offset` is
   * exhausted or `queryMaxResults` (default: 10000) is reached.
   */
  async query(filter: VectorFilter, namespace?: string): Promise<VectorRecord[]> {
    const collection = this.collectionFor(namespace);
    await this.ensureCollection(collection);

    const qdrantFilter = this.convertFilter(filter);
    const results: VectorRecord[] = [];
    let offset: string | number | Record<string, unknown> | null | undefined;

    do {
      const remaining = this.queryMaxResults - results.length;
      if (remaining <= 0) {
        break;
      }
      const limit = Math.min(this.queryPageSize, remaining);
      const response = await withRetry(
        () =>
          this.client.scroll(collection, {
            filter: qdrantFilter,
            with_vector: true,
            with_payload: true,
            limit,
            ...(offset !== undefined && offset !== null ? { offset } : {}),
          }),
        this.retryOptions,
      );

      for (const point of response.points) {
        results.push({
          id: readOriginalId(point),
          vector: point.vector as number[],
          metadata: stripReservedId(point.payload),
        });
        if (results.length >= this.queryMaxResults) {
          break;
        }
      }

      offset = response.next_page_offset;
    } while (offset !== undefined && offset !== null);

    if (results.length >= this.queryMaxResults && offset !== undefined && offset !== null) {
      console.warn(
        `[adapters-qdrant] query() truncated at queryMaxResults=${this.queryMaxResults} for collection "${collection}"`,
      );
    }

    return results;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Convert platform VectorFilter to Qdrant filter format.
   * Preserves full dot-notation field paths (e.g. `meta.author.id`).
   */
  private convertFilter(filter: VectorFilter): Record<string, unknown> {
    const fieldName = filter.field;

    switch (filter.operator) {
      case "eq":
        return { must: [{ key: fieldName, match: { value: filter.value } }] };
      case "ne":
        return {
          must_not: [{ key: fieldName, match: { value: filter.value } }],
        };
      case "in":
        return {
          must: [{ key: fieldName, match: { any: filter.value as unknown[] } }],
        };
      case "nin":
        return {
          must_not: [{ key: fieldName, match: { any: filter.value as unknown[] } }],
        };
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        return {
          must: [
            { key: fieldName, range: { [filter.operator]: filter.value } },
          ],
        };
      default: {
        const unexpected: never = filter.operator;
        throw new TypeError(`Unsupported VectorFilter operator: ${String(unexpected)}`);
      }
    }
  }
}

/**
 * Create Qdrant vector store adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(
  config?: QdrantVectorStoreConfig,
): QdrantVectorStore {
  const fallbackUrl = process.env.QDRANT_URL ?? "http://localhost:6333";
  const finalConfig: QdrantVectorStoreConfig = {
    url: config?.url ?? fallbackUrl,
    apiKey: config?.apiKey ?? process.env.QDRANT_API_KEY,
    collectionName: config?.collectionName,
    dimension: config?.dimension,
    timeout: config?.timeout,
    wait: config?.wait,
    queryMaxResults: config?.queryMaxResults,
    queryPageSize: config?.queryPageSize,
    retry: config?.retry,
  };
  return new QdrantVectorStore(finalConfig);
}

// Default export for direct import
export default createAdapter;
