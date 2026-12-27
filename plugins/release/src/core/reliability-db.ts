/**
 * Canonical 3-entity persistence layer for Release Reliability Analytics.
 *
 * Uses the platform `documentDatabase` adapter (`useDocumentDatabase()`) with
 * collections `release_executions`, `release_attempts`, and `release_events`.
 *
 * IMPORTANT: Never falls back to `.kb/release/registry-cache.json` or any local
 * file cache. When `documentDatabase` is unavailable, callers receive
 * `storageStatus: 'unavailable'` so UI and CLI report degraded state honestly.
 */

import { createHash } from 'node:crypto';
import {
  useDocumentDatabase,
  type BaseDocument,
  type IDocumentDatabase,
} from '@kb-labs/sdk';
import {
  RELIABILITY_COLLECTIONS,
  type ReliabilityStorageStatus,
  type ReleaseAttemptRecord,
  type ReleaseEventKind,
  type ReleaseEventRecord,
  type ReleaseExecutionRecord,
  type ReleaseProvider,
} from '../contracts/schema/reliability.schema.js';

export interface ReliabilityStoreOptions {
  repoRoot: string;
  /** Optional explicit DB handle (useful for tests or callers outside request scope). */
  db?: IDocumentDatabase | null;
}

type ExecutionDoc = ReleaseExecutionRecord & BaseDocument;
type AttemptDoc = ReleaseAttemptRecord & BaseDocument;
type EventDoc = ReleaseEventRecord & BaseDocument;

const ensuredDbs = new WeakSet<IDocumentDatabase>();

function shaPrefix(input: string, len = 24): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

export function buildExecutionKey(parts: {
  projectScope: string;
  provider: ReleaseProvider;
  repo: string;
  externalRunId: string;
}): string {
  return `exec_${shaPrefix(`${parts.projectScope}|${parts.provider}|${parts.repo}|${parts.externalRunId}`)}`;
}

export function buildAttemptKey(parts: {
  projectScope: string;
  provider: ReleaseProvider;
  repo: string;
  externalRunId: string;
  attempt: number;
}): string {
  return `att_${shaPrefix(`${parts.projectScope}|${parts.provider}|${parts.repo}|${parts.externalRunId}|${parts.attempt}`)}`;
}

export function buildEventKey(parts: {
  projectScope: string;
  provider: ReleaseProvider;
  repo: string;
  externalRunId: string;
  attempt: number;
  kind: ReleaseEventKind;
  occurredAt: string;
}): string {
  return `evt_${shaPrefix(`${parts.projectScope}|${parts.provider}|${parts.repo}|${parts.externalRunId}|${parts.attempt}|${parts.kind}|${parts.occurredAt}`)}`;
}

export function resolveReliabilityDb(opts: ReliabilityStoreOptions): IDocumentDatabase | null {
  if ('db' in opts) {
    return opts.db ?? null;
  }
  try {
    return useDocumentDatabase() ?? null;
  } catch {
    return null;
  }
}

async function ensureReliabilityCollections(db: IDocumentDatabase): Promise<void> {
  if (ensuredDbs.has(db)) {
    return;
  }
  await Promise.all([
    db.ensureCollection(RELIABILITY_COLLECTIONS.executions, {
      indexes: [
        { path: 'executionId' },
        { path: 'projectScope' },
        { path: 'provider' },
        { path: 'repo' },
        { path: 'externalRunId' },
        { path: 'startedAt' },
        { path: 'operation' },
        { path: 'track' },
        { path: 'channel' },
      ],
    }),
    db.ensureCollection(RELIABILITY_COLLECTIONS.attempts, {
      indexes: [
        { path: 'attemptId' },
        { path: 'executionId' },
        { path: 'projectScope' },
        { path: 'provider' },
        { path: 'repo' },
        { path: 'externalRunId' },
        { path: 'attempt' },
        { path: 'startedAt' },
      ],
    }),
    db.ensureCollection(RELIABILITY_COLLECTIONS.events, {
      indexes: [
        { path: 'eventId' },
        { path: 'executionId' },
        { path: 'projectScope' },
        { path: 'externalRunId' },
        { path: 'occurredAt' },
      ],
    }),
  ]);
  ensuredDbs.add(db);
}

function stripDocMeta<T extends BaseDocument>(doc: T): Omit<T, 'id' | 'createdAt' | 'updatedAt'> {
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = doc;
  return rest;
}

function latestSyncedAt(items: Array<{ syncedAt?: string }>): string | null {
  let latest: string | null = null;
  for (const item of items) {
    if (item.syncedAt && (!latest || item.syncedAt > latest)) {
      latest = item.syncedAt;
    }
  }
  return latest;
}

export async function upsertReleaseExecutions(
  opts: ReliabilityStoreOptions,
  records: ReleaseExecutionRecord[],
): Promise<{ storageStatus: ReliabilityStorageStatus; count: number }> {
  const db = resolveReliabilityDb(opts);
  if (!db) {
    return { storageStatus: 'unavailable', count: 0 };
  }
  await ensureReliabilityCollections(db);

  for (const record of records) {
    const existing = await db.find<ExecutionDoc>(
      RELIABILITY_COLLECTIONS.executions,
      {
        projectScope: { $eq: record.projectScope },
        provider: { $eq: record.provider },
        repo: { $eq: record.repo },
        externalRunId: { $eq: record.externalRunId },
      },
      { limit: 1 },
    );
    if (existing[0]) {
      const prev = stripDocMeta(existing[0]) as ReleaseExecutionRecord;
      const merged: ReleaseExecutionRecord = {
        ...prev,
        ...record,
        executionId: prev.executionId || record.executionId,
      };
      await db.updateById<ExecutionDoc>(
        RELIABILITY_COLLECTIONS.executions,
        existing[0].id,
        { $set: merged },
      );
    } else {
      await db.insertOne<ExecutionDoc>(
        RELIABILITY_COLLECTIONS.executions,
        record as Omit<ExecutionDoc, 'id' | 'createdAt' | 'updatedAt'>,
      );
    }
  }
  return { storageStatus: 'available', count: records.length };
}

export async function upsertReleaseAttempts(
  opts: ReliabilityStoreOptions,
  records: ReleaseAttemptRecord[],
): Promise<{ storageStatus: ReliabilityStorageStatus; count: number }> {
  const db = resolveReliabilityDb(opts);
  if (!db) {
    return { storageStatus: 'unavailable', count: 0 };
  }
  await ensureReliabilityCollections(db);

  for (const record of records) {
    const existing = await db.find<AttemptDoc>(
      RELIABILITY_COLLECTIONS.attempts,
      {
        projectScope: { $eq: record.projectScope },
        provider: { $eq: record.provider },
        repo: { $eq: record.repo },
        externalRunId: { $eq: record.externalRunId },
        attempt: { $eq: record.attempt },
      },
      { limit: 1 },
    );
    if (existing[0]) {
      const prev = stripDocMeta(existing[0]) as ReleaseAttemptRecord;
      const merged: ReleaseAttemptRecord = {
        ...prev,
        ...record,
        attemptId: prev.attemptId || record.attemptId,
        executionId: prev.executionId || record.executionId,
      };
      await db.updateById<AttemptDoc>(
        RELIABILITY_COLLECTIONS.attempts,
        existing[0].id,
        { $set: merged },
      );
    } else {
      await db.insertOne<AttemptDoc>(
        RELIABILITY_COLLECTIONS.attempts,
        record as Omit<AttemptDoc, 'id' | 'createdAt' | 'updatedAt'>,
      );
    }
  }
  return { storageStatus: 'available', count: records.length };
}

export async function upsertReleaseEvents(
  opts: ReliabilityStoreOptions,
  records: ReleaseEventRecord[],
): Promise<{ storageStatus: ReliabilityStorageStatus; count: number }> {
  const db = resolveReliabilityDb(opts);
  if (!db) {
    return { storageStatus: 'unavailable', count: 0 };
  }
  await ensureReliabilityCollections(db);

  for (const record of records) {
    const existing = await db.find<EventDoc>(
      RELIABILITY_COLLECTIONS.events,
      { eventId: { $eq: record.eventId } },
      { limit: 1 },
    );
    if (existing[0]) {
      await db.updateById<EventDoc>(
        RELIABILITY_COLLECTIONS.events,
        existing[0].id,
        { $set: record },
      );
    } else {
      await db.insertOne<EventDoc>(
        RELIABILITY_COLLECTIONS.events,
        record as Omit<EventDoc, 'id' | 'createdAt' | 'updatedAt'>,
      );
    }
  }
  return { storageStatus: 'available', count: records.length };
}

export interface ReliabilityLedgerResult {
  storageStatus: ReliabilityStorageStatus;
  executions: ReleaseExecutionRecord[];
  attempts: ReleaseAttemptRecord[];
  events: ReleaseEventRecord[];
  lastSyncedAt: string | null;
}

export async function listReliabilityLedger(
  opts: ReliabilityStoreOptions,
  query: { scope?: string; sinceIso?: string; limit?: number } = {},
): Promise<ReliabilityLedgerResult> {
  const db = resolveReliabilityDb(opts);
  if (!db) {
    return {
      storageStatus: 'unavailable',
      executions: [],
      attempts: [],
      events: [],
      lastSyncedAt: null,
    };
  }
  await ensureReliabilityCollections(db);

  const filter: Record<string, unknown> = {};
  if (query.scope) {
    filter['projectScope'] = { $eq: query.scope };
  }
  if (query.sinceIso) {
    filter['startedAt'] = { $gte: query.sinceIso };
  }

  const maxDocs = query.limit ?? 1000;
  const [execDocs, attemptDocs, eventDocs] = await Promise.all([
    db.find<ExecutionDoc>(
      RELIABILITY_COLLECTIONS.executions,
      filter as never,
      { sort: { startedAt: -1 }, limit: maxDocs },
    ),
    db.find<AttemptDoc>(
      RELIABILITY_COLLECTIONS.attempts,
      (query.scope ? { projectScope: { $eq: query.scope } } : {}) as never,
      { sort: { attempt: 1 }, limit: maxDocs * 4 },
    ),
    db.find<EventDoc>(
      RELIABILITY_COLLECTIONS.events,
      (query.scope ? { projectScope: { $eq: query.scope } } : {}) as never,
      { sort: { occurredAt: 1 }, limit: maxDocs * 6 },
    ),
  ]);

  const executions = execDocs.map((doc) => stripDocMeta(doc) as ReleaseExecutionRecord);
  const attempts = attemptDocs
    .map((doc) => stripDocMeta(doc) as ReleaseAttemptRecord)
    .sort((a, b) => a.attempt - b.attempt);
  const events = eventDocs
    .map((doc) => stripDocMeta(doc) as ReleaseEventRecord)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

  return {
    storageStatus: 'available',
    executions,
    attempts,
    events,
    lastSyncedAt: latestSyncedAt([...executions, ...attempts, ...events]),
  };
}
