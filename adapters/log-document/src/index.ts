/**
 * @module @kb-labs/adapters-log-document
 *
 * `ILogPersistence` implementation backed by any `IDocumentDatabase`.
 *
 * This is the dogfooded replacement for the old sqlite-only log persistence
 * adapter: log entries are now stored as documents in a `logs` collection
 * using the same abstraction every other plugin uses. The platform stays
 * driver-agnostic — switch from sqlite to postgres-JSONB and logs follow.
 *
 * Buffering: writes are queued in memory and flushed in batches to amortise
 * per-call overhead. `close()` (and the next flush after batchSize entries)
 * drains the queue.
 *
 * Retention: a periodic timer deletes documents older than the configured
 * thresholds per log level. Without retention the collection grows
 * unbounded — defaults are applied if `retention` is absent.
 *
 * Search: implemented via `$contains` on the message field. Full-text
 * indexing (FTS5, MongoDB text) is intentionally OUT of scope here — that's
 * a backend-specific capability and would leak through the contract. If
 * advanced search is needed, route it via an external index (Meilisearch
 * etc.) and keep this layer simple.
 */

import {
  LOG_CONTEXT_FIELDS,
  computeLogExpiresAt,
  resolveLogRetention,
} from "@kb-labs/sdk/adapters";
import type {
  ILogPersistence,
  CommittedLogIngestItem,
  CommittedLogIngestResult,
  LogPersistenceConfig,
  LogRetentionPolicy,
  LogRecord,
  LogQuery,
  LogLevel,
  IDocumentDatabase,
  IDocumentTransaction,
  DocumentFilter,
  BaseDocument,
} from "@kb-labs/sdk/adapters";

export { manifest } from "./manifest.js";

interface LogDoc extends BaseDocument {
  logId: string;
  timestamp: number;
  expiresAt?: number;
  level: LogLevel;
  message: string;
  fields: Record<string, unknown>;
  source: string;
  commitSeq?: number;
  dedupKey?: string;
  payloadFingerprint?: string;
}

interface LogMetaDoc extends BaseDocument {
  counterKey: string;
  value: number;
}

const META_COLLECTION = "log_meta";
const DEFAULT_MAX_BUFFER_SIZE = 10_000;
const IN_QUERY_CHUNK_SIZE = 500;
const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 10_000;
const RETENTION_BATCH_SIZE = 500;
const MAX_CLEANUP_BATCHES_PER_RUN = 20;

interface LogCursorPayload {
  timestamp: number;
  logId: string;
}

function encodeCursor(doc: { timestamp: number; logId: string }): string {
  const payload: LogCursorPayload = { timestamp: doc.timestamp, logId: doc.logId };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): LogCursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      "timestamp" in parsed &&
      "logId" in parsed &&
      typeof (parsed as LogCursorPayload).timestamp === "number" &&
      Number.isFinite((parsed as LogCursorPayload).timestamp) &&
      typeof (parsed as LogCursorPayload).logId === "string" &&
      (parsed as LogCursorPayload).logId.length > 0
    ) {
      return {
        timestamp: (parsed as LogCursorPayload).timestamp,
        logId: (parsed as LogCursorPayload).logId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isSqliteBusyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "SQLITE_BUSY"
  );
}

export interface DocumentLogPersistenceConfig extends LogPersistenceConfig {
  /** Maximum number of buffered log records kept in memory (default: 10000). */
  maxBufferSize?: number;
}

function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_QUERY_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_QUERY_LIMIT);
}

function clampOffset(offset?: number): number {
  if (offset === undefined || !Number.isFinite(offset) || offset < 0) {
    return 0;
  }
  return Math.floor(offset);
}

export function encodeLogDedupKey(
  tenantId: string,
  nodeId: string,
  clientEventId: string,
): string {
  return `${tenantId.length}:${tenantId}|${nodeId.length}:${nodeId}|${clientEventId.length}:${clientEventId}`;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  fatal: 5,
};

const LEVELS_AT_OR_ABOVE = (min: LogLevel): LogLevel[] => {
  const threshold = LEVEL_ORDER[min];
  return (Object.keys(LEVEL_ORDER) as LogLevel[]).filter(
    (l) => LEVEL_ORDER[l] >= threshold,
  );
};

const DEFAULT_RETENTION: Required<
  Pick<
    LogRetentionPolicy,
    | "maxAgeFatal"
    | "maxAgeError"
    | "maxAgeWarn"
    | "maxAgeLifecycle"
    | "maxAgeDebug"
    | "maxAgeInfo"
    | "cleanupIntervalMs"
  >
> = {
  maxAgeFatal: 30 * 24 * 60 * 60 * 1000,
  maxAgeError: 14 * 24 * 60 * 60 * 1000,
  maxAgeWarn: 7 * 24 * 60 * 60 * 1000,
  maxAgeLifecycle: 7 * 24 * 60 * 60 * 1000,
  maxAgeDebug: 30 * 60 * 1000,
  maxAgeInfo: 72 * 60 * 60 * 1000,
  cleanupIntervalMs: 5 * 60 * 1000, // 5 minutes
};

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return msg.includes("unique") || msg.includes("constraint") || msg.includes("duplicate");
}

export class DocumentLogPersistence implements ILogPersistence {
  private readonly docs: IDocumentDatabase;
  private readonly collection: string;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferSize: number;
  private readonly retentionOwner: boolean;
  private readonly counterKey: string;
  private readonly retention: Required<
    Pick<
      LogRetentionPolicy,
      | "maxAgeFatal"
      | "maxAgeError"
      | "maxAgeWarn"
      | "maxAgeLifecycle"
      | "maxAgeDebug"
      | "maxAgeInfo"
      | "cleanupIntervalMs"
    >
  > & Pick<LogRetentionPolicy, "rules">;

  private buffer: LogRecord[] = [];
  private droppedCount = 0;
  private policyDroppedCount = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;
  private activeRetention: Promise<void> | null = null;
  private closed = false;
  private flushing: Promise<void> | null = null;
  private seqFloor = 0;
  private initialised: Promise<void> | null = null;

  constructor(config: DocumentLogPersistenceConfig) {
    this.docs = config.documentDatabase;
    if (typeof this.docs.transaction !== "function") {
      throw new Error(
        "DocumentLogPersistence requires an IDocumentDatabase with transactional support (docs.transaction).",
      );
    }
    this.collection = config.collection ?? "logs";
    this.batchSize = config.batchSize ?? 100;
    this.flushIntervalMs = config.flushInterval ?? 5_000;
    this.maxBufferSize =
      typeof config.maxBufferSize === "number" &&
      Number.isFinite(config.maxBufferSize) &&
      config.maxBufferSize > 0
        ? Math.floor(config.maxBufferSize)
        : DEFAULT_MAX_BUFFER_SIZE;
    this.counterKey = `commitSeq:${this.collection}`;
    this.retentionOwner =
      config.retentionOwner ?? process.env.KB_LOG_RETENTION_OWNER !== "false";
    this.retention = { ...DEFAULT_RETENTION, ...(config.retention ?? {}) };

    // Kick off initialisation eagerly while attaching a rejection handler so
    // transient startup errors do not trigger UnhandledPromiseRejection and
    // subsequent calls can retry.
    this.ensureInitialised();

    this.flushTimer = setInterval(() => {
      this.scheduleFlush();
    }, this.flushIntervalMs).unref();
    if (this.retentionOwner) {
      this.retentionTimer = setInterval(() => {
        void this.runRetention();
      }, this.retention.cleanupIntervalMs).unref();
    }
  }

  /** Number of buffered log records dropped due to maxBufferSize overflow. */
  get droppedRecords(): number {
    return this.droppedCount;
  }

  /** Number of log records dropped before buffering by retention/persistence policy. */
  get policyDroppedRecords(): number {
    return this.policyDroppedCount;
  }

  private ensureInitialised(): Promise<void> {
    if (!this.initialised) {
      const init = this.initializeCollections();
      init.catch(() => {
        if (this.initialised === init) {
          this.initialised = null;
        }
      });
      this.initialised = init;
    }
    return this.initialised;
  }

  private shouldDropRecord(record: LogRecord): boolean {
    const resolved = resolveLogRetention(record, this.retention);
    return resolved.maxAgeMs === 0;
  }

  private enqueueRecords(records: readonly LogRecord[]): void {
    for (const record of records) {
      this.buffer.push(record);
    }
    if (this.buffer.length > this.maxBufferSize) {
      const overflow = this.buffer.length - this.maxBufferSize;
      this.droppedCount += overflow;
      this.buffer = this.buffer.slice(overflow);
    }
  }

  private async findByInChunks(
    db: IDocumentDatabase,
    field: "logId" | "dedupKey",
    values: readonly string[],
  ): Promise<LogDoc[]> {
    const results: LogDoc[] = [];
    for (let i = 0; i < values.length; i += IN_QUERY_CHUNK_SIZE) {
      const chunk = values.slice(i, i + IN_QUERY_CHUNK_SIZE);
      const rows = await db.find<LogDoc>(
        this.collection,
        { [field]: { $in: chunk } } as DocumentFilter<LogDoc>,
        { limit: chunk.length },
      );
      for (const row of rows) {
        results.push(row);
      }
    }
    return results;
  }

  private async initializeCollections(): Promise<void> {
    await this.docs.ensureCollection(this.collection, {
      indexes: [
        { path: "logId", unique: true },
        { path: "commitSeq" },
        { path: "dedupKey", unique: true, sparse: true },
        { path: "timestamp" },
        { path: ["timestamp", "logId"] },
        { path: "expiresAt" },
        { path: "level" },
        { path: "source" },
        { path: "fields.reasonCode" },
        { path: "fields.logKind" },
        { path: ["fields.tenantId", "timestamp", "logId"] },
        { path: ["fields.tenantId", "fields.projectId", "timestamp", "logId"] },
        { path: ["fields.tenantId", "fields.actorId", "timestamp"] },
        { path: ["fields.tenantId", "fields.event", "timestamp"] },
        { path: ["fields.origin", "timestamp"] },
        { path: ["fields.projectId", "commitSeq"] },
        { path: ["fields.nodeId", "commitSeq"] },
        { path: ["fields.projectId", "timestamp"] },
        { path: ["level", "timestamp"] },
        ...LOG_CONTEXT_FIELDS.map((field) => ({ path: `fields.${field}` })),
      ],
    });
    await this.docs.ensureCollection(META_COLLECTION, {
      indexes: [{ path: "counterKey", unique: true }],
    });
    const existingCounter = await this.docs.find<LogMetaDoc>(
      META_COLLECTION,
      { counterKey: { $eq: this.counterKey } },
      { limit: 1 },
    );
    if (!existingCounter[0]) {
      const latest = await this.docs.find<LogDoc>(
        this.collection,
        { commitSeq: { $exists: true } },
        { sort: { commitSeq: -1 }, limit: 1 },
      );
      const startValue = typeof latest[0]?.commitSeq === "number" ? latest[0].commitSeq : 0;
      try {
        await this.docs.insertOne<LogMetaDoc>(META_COLLECTION, {
          counterKey: this.counterKey,
          value: startValue,
        });
        this.seqFloor = startValue;
      } catch (err) {
        if (!isUniqueConstraintError(err)) {
          throw err;
        }
      }
    } else {
      this.seqFloor = existingCounter[0].value;
    }
  }

  private async runInTx<T>(fn: (db: IDocumentDatabase) => Promise<T>): Promise<T> {
    if (typeof this.docs.transaction !== "function") {
      throw new Error(
        "DocumentLogPersistence requires an IDocumentDatabase with transactional support (docs.transaction).",
      );
    }
    return this.docs.transaction(async (tx) => fn(tx as unknown as IDocumentDatabase));
  }

  private async allocateCommitSeqRangeIn(db: IDocumentDatabase, count: number): Promise<number> {
    if (count <= 0) {
      return this.seqFloor;
    }
    const updated = await db.updateOne<LogMetaDoc>(
      META_COLLECTION,
      { counterKey: { $eq: this.counterKey } },
      { $inc: { value: count } },
    );
    if (updated && typeof updated.value === "number") {
      this.seqFloor = Math.max(this.seqFloor, updated.value);
      return updated.value - count + 1;
    }
    throw new Error(
      `Failed to atomically allocate commitSeq range in "${META_COLLECTION}" for "${this.counterKey}".`,
    );
  }

  private toLogDoc(
    record: LogRecord,
    extra?: { commitSeq?: number },
  ): Omit<LogDoc, "id" | "createdAt" | "updatedAt"> {
    const resolved = resolveLogRetention(record, this.retention);
    const expiresAt = computeLogExpiresAt(record.timestamp, resolved.maxAgeMs);
    const baseFields =
      extra?.commitSeq !== undefined
        ? { ...record.fields, _commitSeq: extra.commitSeq }
        : record.fields;
    return {
      logId: record.id,
      timestamp: record.timestamp,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      level: record.level,
      message: record.message,
      fields:
        expiresAt === undefined
          ? { ...baseFields, retentionUnlimited: true }
          : baseFields,
      source: record.source,
      ...(extra?.commitSeq !== undefined ? { commitSeq: extra.commitSeq } : {}),
    };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Write paths (durable/transactional + buffered)
  // ──────────────────────────────────────────────────────────────────────────

  async append(
    record: LogRecord,
    options?: { tx?: IDocumentTransaction },
  ): Promise<void> {
    if (!options?.tx) {
      await this.ensureInitialised();
    }
    const target = options?.tx ?? this.docs;
    await target.insertOne<LogDoc>(this.collection, this.toLogDoc(record));
  }

  async write(record: LogRecord): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.shouldDropRecord(record)) {
      this.policyDroppedCount += 1;
      return;
    }
    const resolved = resolveLogRetention(record, this.retention);
    this.enqueueRecords([record]);
    if (resolved.immediateFlush || record.level === "error" || record.level === "fatal") {
      await this.flush();
      return;
    }
    if (this.buffer.length >= this.batchSize) {
      this.scheduleFlush();
    }
  }

  async writeBatch(records: LogRecord[]): Promise<void> {
    if (this.closed) {
      return;
    }
    if (records.length === 0) {
      return;
    }
    const kept: LogRecord[] = [];
    for (const record of records) {
      if (this.shouldDropRecord(record)) {
        this.policyDroppedCount += 1;
      } else {
        kept.push(record);
      }
    }
    if (kept.length === 0) {
      return;
    }
    this.enqueueRecords(kept);
    if (this.buffer.length >= this.batchSize) {
      this.scheduleFlush();
    }
  }

  async flush(): Promise<void> {
    while (this.flushing || this.buffer.length > 0) {
      if (this.flushing) {
        await this.flushing;
        continue;
      }
      const batch = this.buffer.splice(0, this.buffer.length);

      this.flushing = (async () => {
        try {
          await this.ensureInitialised();
          // Deduplicate within the in-memory batch first.
          const deduped: LogRecord[] = [];
          const seenLogIds = new Set<string>();
          for (const record of batch) {
            if (seenLogIds.has(record.id)) {
              continue;
            }
            seenLogIds.add(record.id);
            deduped.push(record);
          }

          let committed = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              await this.runInTx(async (db) => {
                const candidateIds = deduped.map((r) => r.id);
                const existing = await this.findByInChunks(db, "logId", candidateIds);
                const existingIds = new Set(existing.map((doc) => doc.logId));
                const toWrite = deduped.filter((r) => !existingIds.has(r.id));
                if (toWrite.length === 0) {
                  return;
                }
                const firstSeq = await this.allocateCommitSeqRangeIn(db, toWrite.length);
                const docs = toWrite.map((r, idx) =>
                  this.toLogDoc(r, { commitSeq: firstSeq + idx }),
                );
                await db.insertMany<LogDoc>(this.collection, docs);
              });
              committed = true;
              break;
            } catch (err) {
              if (!isUniqueConstraintError(err)) {
                throw err;
              }
              // Concurrent unique race aborted the transaction; retry cleanly in a fresh tx.
            }
          }

          if (!committed) {
            // Final fallback: resolve each record in its own fresh transaction.
            for (const record of deduped) {
              for (let singleAttempt = 0; singleAttempt < 2; singleAttempt += 1) {
                try {
                  await this.runInTx(async (db) => {
                    const existing = await db.find<LogDoc>(
                      this.collection,
                      { logId: { $eq: record.id } },
                      { limit: 1 },
                    );
                    if (existing.length > 0) {
                      return;
                    }
                    const firstSeq = await this.allocateCommitSeqRangeIn(db, 1);
                    await db.insertOne<LogDoc>(
                      this.collection,
                      this.toLogDoc(record, { commitSeq: firstSeq }),
                    );
                  });
                  break;
                } catch (singleErr) {
                  if (!isUniqueConstraintError(singleErr)) {
                    throw singleErr;
                  }
                }
              }
            }
          }
        } catch (err) {
          // Re-queue on failure without spread args (prevents V8 stack overflow
          // on large batches), preserving newest records within maxBufferSize.
          const combined = batch.concat(this.buffer);
          if (combined.length > this.maxBufferSize) {
            const overflow = combined.length - this.maxBufferSize;
            this.droppedCount += overflow;
            this.buffer = combined.slice(overflow);
          } else {
            this.buffer = combined;
          }
          throw err;
        } finally {
          this.flushing = null;
        }
      })();
      await this.flushing;
    }
  }

  /**
   * Durable, idempotent batch ingestion for externally attributed node logs.
   * Deduplicates inside the transaction by length-prefixed `(tenantId, nodeId, clientEventId)`
   * and `logId`. Retries duplicate races in a fresh transaction (safe for MongoDB/Postgres
   * where constraint errors abort the active transaction).
   */
  async ingestCommittedBatch(
    items: readonly CommittedLogIngestItem[],
  ): Promise<CommittedLogIngestResult> {
    await this.ensureInitialised();
    if (items.length === 0) {
      return { accepted: [], duplicates: [], conflicts: [] };
    }

    const keyed = items.map((item) => ({
      item,
      dedupKey: encodeLogDedupKey(item.tenantId, item.nodeId, item.clientEventId),
    }));
    const uniqueKeys = [...new Set(keyed.map((entry) => entry.dedupKey))];
    const uniqueLogIds = [...new Set(keyed.map((entry) => entry.item.record.id))];

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.runInTx(async (db) => {
          const existingByDedupRows = await this.findByInChunks(db, "dedupKey", uniqueKeys);
          const existingByLogIdRows = await this.findByInChunks(db, "logId", uniqueLogIds);
          const existingByKey = new Map<string, LogDoc>();
          for (const doc of existingByDedupRows) {
            if (doc.dedupKey) {
              existingByKey.set(doc.dedupKey, doc);
            }
          }
          const existingByLogId = new Map<string, LogDoc>();
          for (const doc of existingByLogIdRows) {
            existingByLogId.set(doc.logId, doc);
          }

          const accepted: LogRecord[] = [];
          const duplicates: string[] = [];
          const conflicts: string[] = [];
          const pending: typeof keyed = [];
          const seenInBatch = new Map<string, string>();
          const seenLogIds = new Map<string, { dedupKey: string; fingerprint: string }>();

          for (const entry of keyed) {
            const existing = existingByKey.get(entry.dedupKey);
            if (existing) {
              if (existing.payloadFingerprint === entry.item.payloadFingerprint) {
                duplicates.push(entry.item.clientEventId);
              } else {
                conflicts.push(entry.item.clientEventId);
              }
              continue;
            }
            const existingById = existingByLogId.get(entry.item.record.id);
            if (existingById) {
              if (
                existingById.dedupKey === entry.dedupKey &&
                existingById.payloadFingerprint === entry.item.payloadFingerprint
              ) {
                duplicates.push(entry.item.clientEventId);
              } else {
                conflicts.push(entry.item.clientEventId);
              }
              continue;
            }
            const inBatchFingerprint = seenInBatch.get(entry.dedupKey);
            if (inBatchFingerprint !== undefined) {
              if (inBatchFingerprint === entry.item.payloadFingerprint) {
                duplicates.push(entry.item.clientEventId);
              } else {
                conflicts.push(entry.item.clientEventId);
              }
              continue;
            }
            const inBatchLogId = seenLogIds.get(entry.item.record.id);
            if (inBatchLogId !== undefined) {
              if (
                inBatchLogId.dedupKey === entry.dedupKey &&
                inBatchLogId.fingerprint === entry.item.payloadFingerprint
              ) {
                duplicates.push(entry.item.clientEventId);
              } else {
                conflicts.push(entry.item.clientEventId);
              }
              continue;
            }
            seenInBatch.set(entry.dedupKey, entry.item.payloadFingerprint);
            seenLogIds.set(entry.item.record.id, {
              dedupKey: entry.dedupKey,
              fingerprint: entry.item.payloadFingerprint,
            });
            pending.push(entry);
          }

          if (pending.length === 0) {
            return { accepted, duplicates, conflicts };
          }

          const firstSeq = await this.allocateCommitSeqRangeIn(db, pending.length);
          const docs: Array<Omit<LogDoc, "id" | "createdAt" | "updatedAt">> =
            pending.map((entry, idx) => ({
              ...this.toLogDoc(entry.item.record, { commitSeq: firstSeq + idx }),
              dedupKey: entry.dedupKey,
              payloadFingerprint: entry.item.payloadFingerprint,
            }));

          await db.insertMany<LogDoc>(this.collection, docs);
          for (const doc of docs) {
            accepted.push(toLogRecord(doc as LogDoc));
          }
          return { accepted, duplicates, conflicts };
        });
      } catch (err) {
        if (!isUniqueConstraintError(err)) {
          throw err;
        }
        // Concurrent unique race aborted the transaction; retry cleanly in a fresh tx.
      }
    }

    // Final fallback: resolve each item independently in its own fresh transaction.
    const accepted: LogRecord[] = [];
    const duplicates: string[] = [];
    const conflicts: string[] = [];
    const seenInBatch = new Map<string, string>();
    const seenLogIds = new Map<string, { dedupKey: string; fingerprint: string }>();

    for (const entry of keyed) {
      const inBatchFp = seenInBatch.get(entry.dedupKey);
      if (inBatchFp !== undefined) {
        if (inBatchFp === entry.item.payloadFingerprint) {
          duplicates.push(entry.item.clientEventId);
        } else {
          conflicts.push(entry.item.clientEventId);
        }
        continue;
      }
      const inBatchId = seenLogIds.get(entry.item.record.id);
      if (inBatchId !== undefined) {
        if (
          inBatchId.dedupKey === entry.dedupKey &&
          inBatchId.fingerprint === entry.item.payloadFingerprint
        ) {
          duplicates.push(entry.item.clientEventId);
        } else {
          conflicts.push(entry.item.clientEventId);
        }
        continue;
      }
      seenInBatch.set(entry.dedupKey, entry.item.payloadFingerprint);
      seenLogIds.set(entry.item.record.id, {
        dedupKey: entry.dedupKey,
        fingerprint: entry.item.payloadFingerprint,
      });

      let resolved = false;
      for (let singleAttempt = 0; singleAttempt < 2; singleAttempt += 1) {
        try {
          const outcome = await this.runInTx(async (db) => {
            const byKey = await db.find<LogDoc>(
              this.collection,
              { dedupKey: { $eq: entry.dedupKey } },
              { limit: 1 },
            );
            if (byKey[0]) {
              return byKey[0].payloadFingerprint === entry.item.payloadFingerprint
                ? { kind: "duplicate" as const }
                : { kind: "conflict" as const };
            }
            const byLogId = await db.find<LogDoc>(
              this.collection,
              { logId: { $eq: entry.item.record.id } },
              { limit: 1 },
            );
            if (byLogId[0]) {
              return byLogId[0].dedupKey === entry.dedupKey &&
                byLogId[0].payloadFingerprint === entry.item.payloadFingerprint
                ? { kind: "duplicate" as const }
                : { kind: "conflict" as const };
            }
            const commitSeq = await this.allocateCommitSeqRangeIn(db, 1);
            const doc: Omit<LogDoc, "id" | "createdAt" | "updatedAt"> = {
              ...this.toLogDoc(entry.item.record, { commitSeq }),
              dedupKey: entry.dedupKey,
              payloadFingerprint: entry.item.payloadFingerprint,
            };
            await db.insertOne<LogDoc>(this.collection, doc);
            return { kind: "accepted" as const, record: toLogRecord(doc as LogDoc) };
          });
          if (outcome.kind === "accepted") {
            accepted.push(outcome.record);
          } else if (outcome.kind === "duplicate") {
            duplicates.push(entry.item.clientEventId);
          } else {
            conflicts.push(entry.item.clientEventId);
          }
          resolved = true;
          break;
        } catch (singleErr) {
          if (!isUniqueConstraintError(singleErr)) {
            throw singleErr;
          }
        }
      }
      if (!resolved) {
        conflicts.push(entry.item.clientEventId);
      }
    }

    return { accepted, duplicates, conflicts };
  }

  async getLatestCommitSeq(): Promise<number> {
    await this.ensureInitialised();
    const rows = await this.docs.find<LogMetaDoc>(
      META_COLLECTION,
      { counterKey: { $eq: this.counterKey } },
      { limit: 1 },
    );
    return typeof rows[0]?.value === "number" ? rows[0].value : 0;
  }

  async queryAfterSeq(
    afterCommitSeq: number,
    filters: LogQuery = {},
    limit = DEFAULT_QUERY_LIMIT,
  ): Promise<LogRecord[]> {
    await this.ensureInitialised();
    const latest = await this.getLatestCommitSeq();
    if (latest <= afterCommitSeq) {
      return [];
    }
    const filter = buildFilter({ ...filters, afterCommitSeq });
    const docs = await this.docs.find<LogDoc>(this.collection, filter, {
      sort: { commitSeq: 1 },
      limit: clampLimit(limit),
    });
    return docs.map(toLogRecord);
  }

  private scheduleFlush(): void {
    void this.flush().catch(() => {
      // The batch was re-queued by flush(). A subsequent interval or write
      // retries it; logging itself must not create an unhandled rejection.
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Read path
  // ──────────────────────────────────────────────────────────────────────────

  async queryCursor(
    query: LogQuery,
    options?: { limit?: number; cursor?: string },
  ): Promise<{ logs: LogRecord[]; nextCursor?: string; hasMore: boolean }> {
    await this.ensureInitialised();
    const limit = clampLimit(options?.limit);
    const baseFilter = buildFilter(query);
    const decoded = options?.cursor ? decodeCursor(options.cursor) : null;
    const cursorClause: DocumentFilter<LogDoc> | null = decoded
      ? {
          $or: [
            { timestamp: { $lt: decoded.timestamp } },
            {
              $and: [
                { timestamp: { $eq: decoded.timestamp } },
                { logId: { $lt: decoded.logId } },
              ],
            },
          ],
        }
      : null;
    const filter: DocumentFilter<LogDoc> =
      cursorClause === null
        ? baseFilter
        : Object.keys(baseFilter).length === 0
          ? cursorClause
          : { $and: [baseFilter, cursorClause] };

    const docs = await this.docs.find<LogDoc>(this.collection, filter, {
      sort: { timestamp: -1, logId: -1 },
      limit: limit + 1,
    });
    const hasMore = docs.length > limit;
    const slice = hasMore ? docs.slice(0, limit) : docs;
    const last = slice[slice.length - 1];
    return {
      logs: slice.map(toLogRecord),
      hasMore,
      ...(hasMore && last ? { nextCursor: encodeCursor(last) } : {}),
    };
  }

  async query(
    query: LogQuery,
    options?: {
      limit?: number;
      offset?: number;
      sortBy?: "timestamp" | "level";
      sortOrder?: "asc" | "desc";
    },
  ): Promise<{ logs: LogRecord[]; total: number; hasMore: boolean }> {
    await this.ensureInitialised();
    const filter = buildFilter(query);
    const limit = clampLimit(options?.limit);
    const offset = clampOffset(options?.offset);
    const sortField = options?.sortBy ?? "timestamp";
    const sortDir = options?.sortOrder === "asc" ? 1 : -1;

    const [total, docs] = await Promise.all([
      this.docs.count<LogDoc>(this.collection, filter),
      this.docs.find<LogDoc>(this.collection, filter, {
        sort: { [sortField]: sortDir, logId: sortDir },
        limit,
        skip: offset,
      }),
    ]);

    return {
      logs: docs.map(toLogRecord),
      total,
      hasMore: offset + docs.length < total,
    };
  }

  async getById(id: string): Promise<LogRecord | null> {
    await this.ensureInitialised();
    const docs = await this.docs.find<LogDoc>(
      this.collection,
      { logId: { $eq: id } },
      { limit: 1 },
    );
    const first = docs[0];
    return first ? toLogRecord(first) : null;
  }

  async search(
    searchText: string,
    options?: { limit?: number; offset?: number; filters?: LogQuery },
  ): Promise<{ logs: LogRecord[]; total: number; hasMore: boolean }> {
    await this.ensureInitialised();
    const textFilter: DocumentFilter<LogDoc> = {
      message: { $contains: searchText },
    };
    const structuredFilter = buildFilter(options?.filters ?? {});
    const filter: DocumentFilter<LogDoc> =
      Object.keys(structuredFilter).length === 0
        ? textFilter
        : { $and: [structuredFilter, textFilter] };
    const limit = clampLimit(options?.limit);
    const offset = clampOffset(options?.offset);

    const [total, docs] = await Promise.all([
      this.docs.count<LogDoc>(this.collection, filter),
      this.docs.find<LogDoc>(this.collection, filter, {
        sort: { timestamp: -1 },
        limit,
        skip: offset,
      }),
    ]);

    return {
      logs: docs.map(toLogRecord),
      total,
      hasMore: offset + docs.length < total,
    };
  }

  async deleteOlderThan(beforeTimestamp: number): Promise<number> {
    await this.ensureInitialised();
    return this.docs.deleteMany<LogDoc>(this.collection, {
      timestamp: { $lt: beforeTimestamp },
    });
  }

  async deleteByLevelOlderThan(
    levels: string[],
    beforeTimestamp: number,
  ): Promise<number> {
    await this.ensureInitialised();
    return this.docs.deleteMany<LogDoc>(this.collection, {
      $and: [
        { level: { $in: levels as LogLevel[] } },
        { timestamp: { $lt: beforeTimestamp } },
      ],
    });
  }

  async getStats(): Promise<{
    totalLogs: number;
    oldestTimestamp: number;
    newestTimestamp: number;
    sizeBytes: number;
  }> {
    await this.ensureInitialised();
    const [totalLogs, oldest, newest] = await Promise.all([
      this.docs.count<LogDoc>(this.collection, {}),
      this.docs.find<LogDoc>(
        this.collection,
        {},
        { sort: { timestamp: 1 }, limit: 1 },
      ),
      this.docs.find<LogDoc>(
        this.collection,
        {},
        { sort: { timestamp: -1 }, limit: 1 },
      ),
    ]);
    // Size is not exposed by IDocumentDatabase by design (it varies wildly
    // by backend). Returning 0 here is honest — callers driving retention
    // by size should configure maxAge instead and stop pretending bytes are
    // a universal currency across drivers.
    return {
      totalLogs,
      oldestTimestamp: oldest[0]?.timestamp ?? 0,
      newestTimestamp: newest[0]?.timestamp ?? 0,
      sizeBytes: 0,
    };
  }

  async close(): Promise<void> {
    if (this.closed) {
      if (this.activeRetention) {
        await this.activeRetention;
      }
      return;
    }
    this.closed = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    await this.flush();
    if (this.activeRetention) {
      await this.activeRetention;
    }
  }

  /** Alias for close(). */
  async dispose(): Promise<void> {
    return this.close();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Retention
  // ──────────────────────────────────────────────────────────────────────────

  private async runRetention(): Promise<void> {
    if (this.closed || this.activeRetention) {
      return;
    }
    this.activeRetention = this.executeRetention().finally(() => {
      this.activeRetention = null;
    });
    await this.activeRetention;
  }

  private async executeRetention(): Promise<void> {
    await this.runRetentionOnce(Date.now());
  }

  /**
   * Delete expired documents using indexed `expiresAt` in bounded batches,
   * and migrate/clean legacy rows missing `expiresAt` according to their true rule.
   */
  async runRetentionOnce(now: number = Date.now()): Promise<number> {
    try {
      await this.ensureInitialised();
    } catch (error) {
      if (isSqliteBusyError(error)) {
        return 0;
      }
      throw error;
    }

    let totalDeleted = 0;

    for (let batch = 0; batch < MAX_CLEANUP_BATCHES_PER_RUN; batch += 1) {
      try {
        const expired = await this.docs.find<LogDoc>(
          this.collection,
          { expiresAt: { $lte: now } },
          { sort: { expiresAt: 1 }, limit: RETENTION_BATCH_SIZE },
        );
        if (expired.length === 0) {
          break;
        }
        const ids = expired.map((doc) => doc.logId);
        totalDeleted += await this.docs.deleteMany<LogDoc>(this.collection, {
          logId: { $in: ids },
        });
        if (expired.length < RETENTION_BATCH_SIZE) {
          break;
        }
      } catch (error) {
        if (isSqliteBusyError(error)) {
          break;
        }
        throw error;
      }
    }

    // Legacy cleanup / migration for pre-migration docs missing `expiresAt` (bounded per run).
    // Filter out `fields.retentionUnlimited: true` in the query so unlimited rows cannot starve cleanup,
    // and evaluate each legacy doc against its true retention rule (never blindly applying `maxAgeInfo`).
    try {
      const legacyDocs = await this.docs.find<LogDoc>(
        this.collection,
        {
          $and: [
            { expiresAt: { $exists: false } },
            { "fields.retentionUnlimited": { $ne: true } },
          ],
        } as DocumentFilter<LogDoc>,
        { sort: { timestamp: 1 }, limit: RETENTION_BATCH_SIZE },
      );
      const deletableIds: string[] = [];
      for (const doc of legacyDocs) {
        if (doc.fields?.retentionUnlimited === true) {
          continue;
        }
        // Keep origin/master lifecycle retention when no explicit rules override it.
        if (
          !this.retention.rules?.length &&
          doc.level === "info" &&
          doc.fields?.logKind === "lifecycle" &&
          typeof doc.fields?.event !== "string"
        ) {
          const cutoff = this.retention.maxAgeLifecycle > 0 ? now - this.retention.maxAgeLifecycle : now + 1;
          if (doc.timestamp < cutoff) {
            deletableIds.push(doc.logId);
          } else if (this.retention.maxAgeLifecycle > 0) {
            await this.docs.updateOne<LogDoc>(
              this.collection,
              { logId: doc.logId },
              { $set: { expiresAt: doc.timestamp + this.retention.maxAgeLifecycle } },
            );
          }
          continue;
        }
        const record: LogRecord = {
          id: doc.logId,
          timestamp: doc.timestamp,
          level: doc.level,
          message: doc.message,
          fields: doc.fields ?? {},
          source: doc.source,
        };
        const policy = resolveLogRetention(record, this.retention);
        const computed = computeLogExpiresAt(doc.timestamp, policy.maxAgeMs);
        if (computed === undefined) {
          await this.docs.updateOne<LogDoc>(
            this.collection,
            { logId: doc.logId },
            { $set: { fields: { ...(doc.fields ?? {}), retentionUnlimited: true } } },
          );
        } else if (computed <= now) {
          deletableIds.push(doc.logId);
        } else {
          await this.docs.updateOne<LogDoc>(
            this.collection,
            { logId: doc.logId },
            { $set: { expiresAt: computed } },
          );
        }
      }
      if (deletableIds.length > 0) {
        totalDeleted += await this.docs.deleteMany<LogDoc>(this.collection, {
          logId: { $in: deletableIds },
        });
      }
    } catch (error) {
      if (!isSqliteBusyError(error)) {
        // Ignore adapters that do not support $exists/$ne cleanly.
      }
    }

    return totalDeleted;
  }

  private async expire(
    levels: LogLevel[],
    maxAge: number,
    now: number,
  ): Promise<void> {
    await this.deleteByLevelOlderThan(
      levels,
      maxAge > 0 ? now - maxAge : now + 1,
    );
  }
}

function buildPatternClause(
  fieldPath: string,
  value: string | readonly string[] | undefined,
): DocumentFilter<LogDoc> | null {
  if (value === undefined) {
    return null;
  }
  const list = Array.isArray(value) ? value : [value];
  const normalized = list
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter(Boolean);
  if (normalized.length === 0) {
    return null;
  }
  const hasPrefix = normalized.some((v) => v.endsWith("*"));
  if (!hasPrefix) {
    return normalized.length === 1
      ? { [fieldPath]: { $eq: normalized[0] } }
      : { [fieldPath]: { $in: normalized } };
  }
  const clauses: Array<DocumentFilter<LogDoc>> = normalized.map((entry) =>
    entry.endsWith("*")
      ? { [fieldPath]: { $startsWith: entry.slice(0, -1) } }
      : { [fieldPath]: { $eq: entry } },
  );
  return clauses.length === 1 ? clauses[0]! : { $or: clauses };
}

const buildFilter = (query: LogQuery): DocumentFilter<LogDoc> => {
  const clauses: Array<DocumentFilter<LogDoc>> = [];
  if (query.levels && query.levels.length > 0) {
    clauses.push({ level: { $in: query.levels } });
  } else if (query.level !== undefined) {
    clauses.push({ level: { $in: LEVELS_AT_OR_ABOVE(query.level) } });
  }
  if (query.reasonCode !== undefined) {
    clauses.push({ ["fields.reasonCode"]: { $eq: query.reasonCode } } as DocumentFilter<LogDoc>);
  }
  if (query.afterCommitSeq !== undefined) {
    clauses.push({ commitSeq: { $gt: query.afterCommitSeq } });
  }
  if (query.source !== undefined) {
    clauses.push({ source: { $eq: query.source } });
  }
  if (query.from !== undefined) {
    clauses.push({ timestamp: { $gte: query.from } });
  }
  if (query.to !== undefined) {
    clauses.push({ timestamp: { $lte: query.to } });
  }
  for (const field of LOG_CONTEXT_FIELDS) {
    const value = query[field];
    if (value !== undefined) {
      clauses.push({ [`fields.${field}`]: { $eq: value } });
    }
  }
  const ext = query as Record<string, unknown>;
  for (const extraField of [
    "eventId",
    "actorId",
    "actorType",
    "actorLabel",
    "origin",
    "outcome",
    "targetType",
    "targetId",
    "credentialId",
  ]) {
    const v = ext[extraField];
    if (typeof v === "string" && v.length > 0 && !(LOG_CONTEXT_FIELDS as readonly string[]).includes(extraField)) {
      clauses.push({ [`fields.${extraField}`]: { $eq: v } });
    }
  }
  const eventFilter = buildPatternClause("fields.event", ext["event"] as string | readonly string[] | undefined);
  if (eventFilter) {
    clauses.push(eventFilter);
  }
  if (clauses.length === 0) {
    return {};
  }
  if (clauses.length === 1) {
    return clauses[0]!;
  }
  return { $and: clauses };
};

const toLogRecord = (doc: LogDoc): LogRecord => {
  const fields = doc.fields && typeof doc.fields === "object" ? doc.fields : {};
  return {
    id: doc.logId,
    timestamp: doc.timestamp,
    level: doc.level,
    message: doc.message,
    fields:
      typeof doc.commitSeq === "number" && fields._commitSeq === undefined
        ? { ...fields, _commitSeq: doc.commitSeq }
        : fields,
    source: doc.source,
  };
};

export function createAdapter(
  config: DocumentLogPersistenceConfig,
  deps?: Record<string, unknown>,
): DocumentLogPersistence {
  // deps.documentDatabase is injected by the adapter-loader when the manifest
  // declares requires.adapters = [{ id: "documentDatabase" }]. Merge it in so
  // callers don't need to duplicate the reference in adapterOptions config.
  const resolved: DocumentLogPersistenceConfig = deps?.["documentDatabase"]
    ? {
        ...config,
        documentDatabase: deps["documentDatabase"] as IDocumentDatabase,
      }
    : config;
  return new DocumentLogPersistence(resolved);
}

export default createAdapter;
