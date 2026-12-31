/**
 * Behavioural tests for DocumentLogPersistence.
 *
 * Uses the sqlite-backed document database as the backing store — same
 * contract any other driver would satisfy. If you swap the factory for
 * mongo or postgres-JSONB the assertions still hold.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { DocumentLogPersistence, manifest } from '../index.js';
import type { IDocumentDatabase, LogRecord } from '@kb-labs/sdk/adapters';

const record = (over: Partial<LogRecord>): LogRecord => ({
  id: over.id ?? `log-${Math.random().toString(36).slice(2)}`,
  timestamp: over.timestamp ?? Date.now(),
  level: over.level ?? 'info',
  message: over.message ?? 'msg',
  fields: over.fields ?? {},
  source: over.source ?? 'test',
});

describe('DocumentLogPersistence (sqlite-backed)', () => {
  const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  let persistence: DocumentLogPersistence;

  beforeAll(async () => {
    persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs_test',
      batchSize: 5,
      flushInterval: 50,
      retention: { cleanupIntervalMs: 60_000 },
    });
  });

  afterAll(async () => {
    await persistence.close();
    await docs.close();
  });

  beforeEach(async () => {
    await docs.deleteMany('logs_test', {});
  });

  it('writes and reads back a single record by id', async () => {
    const rec = record({ id: 'log-x', message: 'hello world' });
    await persistence.write(rec);
    // Force flush by writing enough to exceed batchSize.
    for (let i = 0; i < 5; i++) {await persistence.write(record({ id: `pad-${i}` }));}
    await new Promise((r) => { setTimeout(r, 100); });
    const fetched = await persistence.getById('log-x');
    expect(fetched).not.toBeNull();
    expect(fetched!.message).toBe('hello world');
  });

  it('flushes buffered records at shutdown regardless of severity', async () => {
    const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
    const records = levels.map((level) => record({ id: `shutdown-${level}`, level }));
    const shutdownPersistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'shutdown_logs_test',
      batchSize: 100,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    });
    await shutdownPersistence.writeBatch(records);

    await shutdownPersistence.close();

    const result = await shutdownPersistence.query({}, { limit: 100 });
    expect(result.logs.map((log) => log.id).sort()).toEqual(records.map((log) => log.id).sort());
  });

  // case: S-203.26
  it('makes an error record queryable before write resolves', async () => {
    const immediate = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'error_visibility_test',
      batchSize: 100,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    });
    const correlationId = 'rest-error-correlation';
    try {
      await immediate.write(record({
        id: 'rest-error-log',
        level: 'error',
        message: 'Plugin handler failed',
        fields: { correlationId },
      }));

      const result = await immediate.query({ correlationId }, { limit: 10 });
      expect(result.logs).toContainEqual(expect.objectContaining({
        id: 'rest-error-log',
        level: 'error',
        fields: expect.objectContaining({ correlationId }),
      }));
    } finally {
      await immediate.close();
      await docs.deleteMany('error_visibility_test', {});
    }
  });

  it('flushes a concurrent error record after an in-flight batch', async () => {
    let releaseFirstInsert!: () => void;
    let signalFirstInsert!: () => void;
    const firstInsertStarted = new Promise<void>((resolve) => { signalFirstInsert = resolve; });
    const firstInsertReleased = new Promise<void>((resolve) => { releaseFirstInsert = resolve; });
    const originalInsertMany = docs.insertMany.bind(docs);
    let firstInsert = true;
    const insertSpy = vi.spyOn(docs, 'insertMany').mockImplementation(async (...args) => {
      if (firstInsert) {
        firstInsert = false;
        signalFirstInsert();
        await firstInsertReleased;
      }
      return originalInsertMany(...args);
    });
    const concurrent = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'concurrent_error_visibility_test',
      batchSize: 1,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    });
    try {
      await concurrent.writeBatch([record({ id: 'in-flight-info' })]);
      await firstInsertStarted;
      const correlationId = 'concurrent-rest-error-correlation';
      const errorWrite = concurrent.write(record({
        id: 'concurrent-rest-error',
        level: 'error',
        fields: { correlationId },
      }));
      releaseFirstInsert();
      await errorWrite;

      const result = await concurrent.query({ correlationId }, { limit: 10 });
      expect(insertSpy).toHaveBeenCalledTimes(2);
      expect(result.logs.map((log) => log.id)).toContain('concurrent-rest-error');
    } finally {
      releaseFirstInsert();
      insertSpy.mockRestore();
      await concurrent.close();
      await docs.deleteMany('concurrent_error_visibility_test', {});
    }
  });

  it('writeBatch persists all entries', async () => {
    const batch = [
      record({ id: 'a', level: 'info', message: 'one' }),
      record({ id: 'b', level: 'warn', message: 'two' }),
      record({ id: 'c', level: 'error', message: 'three' }),
    ];
    await persistence.writeBatch(batch);
    await new Promise((r) => { setTimeout(r, 120); });
    const result = await persistence.query({}, { limit: 100 });
    expect(result.total).toBe(3);
  });

  it('query filters by minimum level', async () => {
    await persistence.writeBatch([
      record({ id: 'd1', level: 'debug', message: 'd' }),
      record({ id: 'i1', level: 'info', message: 'i' }),
      record({ id: 'w1', level: 'warn', message: 'w' }),
      record({ id: 'e1', level: 'error', message: 'e' }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });
    const result = await persistence.query({ level: 'warn' }, { limit: 100 });
    expect(result.logs.map((l) => l.id).sort()).toEqual(['e1', 'w1']);
  });

  // case: S-122.3
  it('filters workflow run and step execution before applying pagination', async () => {
    const timestamp = Date.now();
    await persistence.writeBatch([
      record({
        id: 'matching-run-and-execution',
        timestamp: timestamp - 3000,
        fields: { runId: 'run-1', executionId: 'exec-1', traceId: 'trace-1' },
      }),
      record({
        id: 'same-run-other-execution',
        timestamp: timestamp - 2000,
        fields: { runId: 'run-1', executionId: 'exec-2' },
      }),
      record({
        id: 'other-run-same-execution',
        timestamp: timestamp - 1000,
        fields: { runId: 'run-2', executionId: 'exec-1' },
      }),
      record({
        id: 'same-run-execution-other-trace',
        timestamp: timestamp - 500,
        fields: { runId: 'run-1', executionId: 'exec-1', traceId: 'trace-2' },
      }),
    ]);
    await new Promise((resolve) => { setTimeout(resolve, 120); });

    const result = await persistence.query(
      { runId: 'run-1', executionId: 'exec-1', traceId: 'trace-1' },
      { limit: 1, offset: 0 },
    );

    expect(result.total).toBe(1);
    expect(result.logs.map((log) => log.id)).toEqual(['matching-run-and-execution']);
  });

  it('search finds substring matches in message', async () => {
    await persistence.writeBatch([
      record({ id: '1', message: 'database connection lost' }),
      record({ id: '2', message: 'database OK' }),
      record({ id: '3', message: 'unrelated' }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });
    const result = await persistence.search('database');
    expect(result.total).toBe(2);
    expect(result.logs.map((l) => l.id).sort()).toEqual(['1', '2']);
  });

  it('search combines text and structured context filters', async () => {
    await persistence.writeBatch([
      record({ id: 'state', message: 'Service ready', fields: { serviceId: 'state-daemon' } }),
      record({ id: 'rest', message: 'Service ready', fields: { serviceId: 'rest' } }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });

    const result = await persistence.search('Service ready', {
      filters: { serviceId: 'state-daemon' },
    });

    expect(result.logs.map((log) => log.id)).toEqual(['state']);
  });

  it('deleteOlderThan removes ancient logs', async () => {
    const old = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const fresh = Date.now();
    await persistence.writeBatch([
      record({ id: 'old-1', timestamp: old }),
      record({ id: 'old-2', timestamp: old }),
      record({ id: 'fresh-1', timestamp: fresh }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });
    const removed = await persistence.deleteOlderThan(fresh - 60_000);
    expect(removed).toBe(2);
    const remaining = await persistence.query({}, { limit: 100 });
    expect(remaining.logs.map((l) => l.id)).toEqual(['fresh-1']);
  });

  it('deleteByLevelOlderThan respects level filter', async () => {
    const t = Date.now() - 60_000;
    await persistence.writeBatch([
      record({ id: 'd', level: 'debug', timestamp: t }),
      record({ id: 'i', level: 'info', timestamp: t }),
      record({ id: 'e', level: 'error', timestamp: t }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });
    const removed = await persistence.deleteByLevelOlderThan(['debug', 'trace'], Date.now());
    expect(removed).toBe(1);
    const survivors = await persistence.query({}, { limit: 100 });
    expect(survivors.logs.map((l) => l.id).sort()).toEqual(['e', 'i']);
  });

  it('getStats reports counts and bounds', async () => {
    const now = Date.now();
    await persistence.writeBatch([
      record({ id: 'a', timestamp: now - 1000 }),
      record({ id: 'b', timestamp: now }),
      record({ id: 'c', timestamp: now + 1000 }),
    ]);
    await new Promise((r) => { setTimeout(r, 120); });
    const stats = await persistence.getStats();
    expect(stats.totalLogs).toBe(3);
    expect(stats.oldestTimestamp).toBe(now - 1000);
    expect(stats.newestTimestamp).toBe(now + 1000);
  });
});

// ── Regression: createAdapter must wire deps.documentDatabase (bug fix) ──────

describe('createAdapter factory', () => {
  it('accepts documentDatabase via deps second argument (adapter-loader pattern)', async () => {
    // The adapter-loader always calls createAdapter(config, deps) — deps carries
    // adapter dependencies declared in the manifest requires.adapters array.
    // Before the fix, createAdapter ignored deps and config.documentDatabase was
    // undefined, causing `this.docs.ensureCollection` to throw on construction.
    const { createAdapter } = await import('../index.js');
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });

    // Simulate what adapter-loader does: deps contains the resolved adapter
    const adapter = createAdapter({ collection: 'logs' } as any, {
      documentDatabase: db,
    });

    // If construction succeeded without throwing, the fix works
    expect(adapter).toBeDefined();
    await adapter.close();
  });

  it('falls back to config.documentDatabase when deps is absent', async () => {
    const { createAdapter } = await import('../index.js');
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });

    // Direct usage (no loader) — documentDatabase in config as before
    const adapter = createAdapter({ collection: 'logs', documentDatabase: db });
    expect(adapter).toBeDefined();
    await adapter.close();
  });
});

// ── Hardening regressions ────────────────────────────────────────────────────

describe('DocumentLogPersistence hardening', () => {
  it('syncs manifest version to 2.123.0', () => {
    expect(manifest.version).toBe('2.123.0');
  });

  it('retries initialisation after transient failure without unhandled rejection', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const origEnsure = db.ensureCollection.bind(db);
    let attempts = 0;
    vi.spyOn(db, 'ensureCollection').mockImplementation(async (...args) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('transient startup failure');
      }
      return origEnsure(...args);
    });

    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'retry_init_test',
      batchSize: 10,
      flushInterval: 60_000,
      retentionOwner: false,
    });

    // First attempt fails (and must not trigger UnhandledPromiseRejection).
    await expect(adapter.getStats()).rejects.toThrow('transient startup failure');
    // Subsequent call retries and succeeds.
    await expect(adapter.getStats()).resolves.toMatchObject({ totalLogs: 0 });
    await adapter.dispose();
    await db.close();
  });

  it('requeues large failed batches without stack overflow and enforces maxBufferSize', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const origTx = db.transaction!.bind(db);
    let failFlush = true;
    vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
      if (failFlush) {
        throw new Error('db down');
      }
      return origTx(fn);
    });

    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'requeue_cap_test',
      batchSize: 200_000,
      flushInterval: 60_000,
      maxBufferSize: 100,
      retentionOwner: false,
    });

    // Insert 150_000 entries? Even 150 entries with a lower cap tests cap, and a
    // second adapter with 150_000 tests no V8 stack overflow on requeue.
    const batch = Array.from({ length: 150 }, (_, i) => record({ id: `cap-${i}`, message: `m-${i}` }));
    await adapter.writeBatch(batch);
    expect(adapter.droppedRecords).toBe(50);

    await expect(adapter.flush()).rejects.toThrow('db down');
    failFlush = false;
    await adapter.flush();
    const res = await adapter.query({}, { limit: 200 });
    expect(res.total).toBe(100);
    expect(res.logs.some((l) => l.id === 'cap-149')).toBe(true);
    expect(res.logs.some((l) => l.id === 'cap-0')).toBe(false);
    await adapter.close();

    // Verify large requeue (> 120_000 items, would exceed V8 call-stack arg limit with unshift(...batch))
    failFlush = true;
    const hugeAdapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'requeue_huge_test',
      batchSize: 500_000,
      flushInterval: 60_000,
      maxBufferSize: 150_000,
      retentionOwner: false,
    });
    const hugeBatch = Array.from({ length: 130_000 }, (_, i) => record({ id: `h-${i}` }));
    await hugeAdapter.writeBatch(hugeBatch);
    await expect(hugeAdapter.flush()).rejects.toThrow('db down');
    failFlush = false;
    await hugeAdapter.close();
    await db.close();
  }, 30_000);

  it('guards runRetention() overlap and awaits active retention in close()', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    let releaseDelete: () => void = () => {};
    let deleteStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => { deleteStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    let deleteCalls = 0;

    const origDeleteMany = db.deleteMany.bind(db);
    vi.spyOn(db, 'deleteMany').mockImplementation(async (...args) => {
      deleteCalls += 1;
      if (deleteCalls === 1) {
        deleteStarted();
        await gate;
      }
      return origDeleteMany(...args);
    });

    await db.ensureCollection('retention_overlap_test');
    await db.insertOne('retention_overlap_test', {
      logId: 'expired-overlap-seed',
      timestamp: Date.now() - 10_000,
      expiresAt: Date.now() - 1_000,
      level: 'info',
      message: 'expired seed',
      fields: {},
      source: 'test',
    });

    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'retention_overlap_test',
      batchSize: 10,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 25 },
    });

    await started;
    // Allow several interval ticks while the first retention sweep is blocked.
    await new Promise((resolve) => { setTimeout(resolve, 90); });
    expect(deleteCalls).toBe(1);

    let closeFinished = false;
    const closing = adapter.close().then(() => { closeFinished = true; });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(closeFinished).toBe(false);

    releaseDelete();
    await closing;
    expect(closeFinished).toBe(true);
    await db.close();
  });

  it('drops debug and trace records when maxAgeDebug is 0', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'drop_debug_test',
      batchSize: 10,
      flushInterval: 60_000,
      retentionOwner: false,
      retention: { maxAgeDebug: 0 },
    });

    await adapter.write(record({ id: 'dbg-1', level: 'debug' }));
    await adapter.write(record({ id: 'trc-1', level: 'trace' }));
    await adapter.writeBatch([
      record({ id: 'dbg-2', level: 'debug' }),
      record({ id: 'inf-1', level: 'info' }),
    ]);
    await adapter.flush();

    const res = await adapter.query({}, { limit: 10 });
    expect(res.logs.map((l) => l.id)).toEqual(['inf-1']);
    await adapter.close();
    await db.close();
  });

  it('guards null/undefined doc.fields in toLogRecord() and clamps limit/offset', async () => {
    const findMock = vi.fn(async (collection: string) => {
      if (collection === 'log_meta') {
        return [
          {
            id: 'meta-1',
            createdAt: 1,
            updatedAt: 1,
            counterKey: 'commitSeq:clamp_test',
            value: 7,
          },
        ];
      }
      return [
        {
          id: 'row-1',
          createdAt: 1,
          updatedAt: 1,
          logId: 'null-fields-log',
          timestamp: Date.now(),
          level: 'info' as const,
          message: 'legacy row',
          fields: null as unknown as Record<string, unknown>,
          source: 'legacy',
          commitSeq: 7,
        },
      ];
    });
    const stubDb: IDocumentDatabase = {
      ensureCollection: vi.fn(async () => {}),
      find: findMock as unknown as IDocumentDatabase['find'],
      findStream: async function* () {},
      findById: vi.fn(async () => null),
      insertOne: vi.fn(async (_c, doc) => ({ ...doc, id: '1', createdAt: 1, updatedAt: 1 })),
      insertMany: vi.fn(async () => []),
      updateOne: vi.fn(async () => null),
      updateMany: vi.fn(async () => 0),
      updateById: vi.fn(async () => null),
      deleteById: vi.fn(async () => false),
      deleteMany: vi.fn(async () => 0),
      bulkWrite: vi.fn(async () => ({ inserted: 0, updated: 0, deleted: 0 })),
      count: vi.fn(async () => 1),
      transaction: vi.fn(async (fn) => fn(stubDb as never)),
      ping: vi.fn(async () => ({ ok: true, latencyMs: 0 })),
      close: vi.fn(async () => {}),
    };

    const adapter = new DocumentLogPersistence({
      documentDatabase: stubDb,
      collection: 'clamp_test',
      retentionOwner: false,
    });

    const queryRes = await adapter.query({}, { limit: -5, offset: -10 });
    expect(queryRes.logs[0]?.fields).toEqual({ _commitSeq: 7 });
    expect(findMock).toHaveBeenLastCalledWith(
      'clamp_test',
      {},
      expect.objectContaining({ limit: 100, skip: 0 }),
    );

    await adapter.search('legacy', { limit: 999_999, offset: -1 });
    expect(findMock).toHaveBeenLastCalledWith(
      'clamp_test',
      { message: { $contains: 'legacy' } },
      expect.objectContaining({ limit: 10_000, skip: 0 }),
    );

    await adapter.queryAfterSeq(0, {}, 0);
    expect(findMock).toHaveBeenLastCalledWith(
      'clamp_test',
      { commitSeq: { $gt: 0 } },
      expect.objectContaining({ limit: 100 }),
    );

    await adapter.close();
  });

  it('chunks $in queries to <= 500 items in ingestCommittedBatch()', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const inSizes: number[] = [];
    const origTx = db.transaction!.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(async (fn) =>
      origTx(async (tx) => {
        const origFind = tx.find.bind(tx);
        vi.spyOn(tx, 'find').mockImplementation(async (collection, filter, options) => {
          const rec = filter as Record<string, { $in?: unknown[] } | undefined>;
          if (rec.dedupKey?.$in) {inSizes.push(rec.dedupKey.$in.length);}
          if (rec.logId?.$in) {inSizes.push(rec.logId.$in.length);}
          return origFind(collection, filter, options);
        });
        return fn(tx);
      }),
    );

    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'chunk_in_test',
      retentionOwner: false,
    });

    const items = Array.from({ length: 1200 }, (_, i) => ({
      record: record({ id: `chunk-log-${i}` }),
      tenantId: 't1',
      nodeId: 'n1',
      clientEventId: `evt-${i}`,
      payloadFingerprint: `fp-${i}`,
    }));

    const result = await adapter.ingestCommittedBatch(items);
    expect(result.accepted).toHaveLength(1200);
    expect(inSizes.length).toBeGreaterThanOrEqual(6);
    expect(Math.max(...inSizes)).toBeLessThanOrEqual(500);

    await adapter.close();
    await db.close();
  });

  // case: S-480.1
  // case: S-480.5
  it('drops probe/polling debug/trace records before buffering while persisting escalated, business debug, and audit append()', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const insertManySpy = vi.spyOn(db, 'insertMany');
    const adapter = new DocumentLogPersistence({
      documentDatabase: db,
      collection: 'policy_drop_test',
      retentionOwner: false,
      retention: { maxAgeDebug: 30 * 60_000 },
    });

    await adapter.write(record({ id: 'poll-dbg', level: 'debug', fields: { 'http.request_kind': 'polling' } }));
    await adapter.write(record({ id: 'probe-trc', level: 'trace', fields: { 'http.request_kind': 'probe' } }));
    await adapter.writeBatch([
      record({ id: 'batch-poll-dbg', level: 'debug', fields: { 'http.request_kind': 'polling' } }),
      record({ id: 'batch-probe-dbg', level: 'debug', fields: { 'http.request_kind': 'probe' } }),
    ]);

    expect((adapter as unknown as { policyDroppedRecords: number }).policyDroppedRecords).toBe(4);
    await adapter.flush();
    expect(insertManySpy).not.toHaveBeenCalled();

    await adapter.write(record({ id: 'biz-dbg', level: 'debug', fields: { 'http.request_kind': 'business' } }));
    await adapter.write(record({ id: 'no-kind-dbg', level: 'debug', fields: {} }));
    await adapter.write(record({ id: 'poll-slow-info', level: 'info', fields: { 'http.request_kind': 'polling' } }));
    await adapter.write(record({ id: 'probe-5xx-warn', level: 'warn', fields: { 'http.request_kind': 'probe' } }));
    await db.transaction(async (tx) => {
      await adapter.append(
        record({
          id: 'audit-append',
          level: 'debug',
          fields: { 'http.request_kind': 'probe', origin: 'platform', event: 'auth.login' },
        }),
        { tx },
      );
      await adapter.append(
        record({
          id: 'tx-policy-exempt',
          level: 'debug',
          fields: { 'http.request_kind': 'polling' },
        }),
        { tx },
      );
    });
    await adapter.flush();

    const stored = await adapter.query({}, { limit: 20 });
    const ids = stored.logs.map((l) => l.id).sort();
    expect(ids).toEqual(['audit-append', 'biz-dbg', 'no-kind-dbg', 'poll-slow-info', 'probe-5xx-warn', 'tx-policy-exempt']);
    expect(adapter.policyDroppedRecords).toBe(4);

    await adapter.close();
    await db.close();
  });
});
