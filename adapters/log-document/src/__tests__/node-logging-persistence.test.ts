import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import { DocumentLogPersistence, encodeLogDedupKey } from '../index.js';
import type { LogRecord } from '@kb-labs/sdk/adapters';

const makeRecord = (over: Partial<LogRecord>): LogRecord => ({
  id: over.id ?? `log-${Math.random().toString(36).slice(2)}`,
  timestamp: over.timestamp ?? Date.now(),
  level: over.level ?? 'info',
  message: over.message ?? 'msg',
  fields: over.fields ?? {},
  source: over.source ?? 'host-agent',
});

describe('DocumentLogPersistence node logging, commitSeq & idempotency', () => {
  const docs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  let persistence: DocumentLogPersistence;

  beforeAll(async () => {
    persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'node_logs_test',
      batchSize: 100,
      flushInterval: 60_000,
      retentionOwner: false,
    });
  });

  afterAll(async () => {
    await persistence.close();
    await docs.close();
  });

  beforeEach(async () => {
    await docs.deleteMany('node_logs_test', {});
  });

  // case: S-421.8
  it('assigns monotonic commitSeq and deduplicates length-prefixed keys without blocking siblings', async () => {
    expect(encodeLogDedupKey('t:1', 'n1', 'e1')).not.toBe(encodeLogDedupKey('t', '1:n1', 'e1'));

    const first = await persistence.ingestCommittedBatch([
      {
        record: makeRecord({ id: 'ulid-1', message: 'Connected', fields: { nodeId: 'host_1', tenantId: 'ns1' } }),
        tenantId: 'ns1',
        nodeId: 'host_1',
        clientEventId: 'evt-1',
        payloadFingerprint: 'fp-1',
      },
      {
        record: makeRecord({ id: 'ulid-2', message: 'Started', fields: { nodeId: 'host_1', tenantId: 'ns1' } }),
        tenantId: 'ns1',
        nodeId: 'host_1',
        clientEventId: 'evt-2',
        payloadFingerprint: 'fp-2',
      },
    ]);
    expect(first.accepted).toHaveLength(2);
    expect(first.duplicates).toEqual([]);
    expect(first.conflicts).toEqual([]);
    const seq1 = first.accepted[0]!.fields._commitSeq as number;
    const seq2 = first.accepted[1]!.fields._commitSeq as number;
    expect(seq2).toBeGreaterThan(seq1);

    // Retry with one duplicate, one conflicting payload, and one new valid event.
    const second = await persistence.ingestCommittedBatch([
      {
        record: makeRecord({ id: 'ulid-1-retry', message: 'Connected', fields: { nodeId: 'host_1', tenantId: 'ns1' } }),
        tenantId: 'ns1',
        nodeId: 'host_1',
        clientEventId: 'evt-1',
        payloadFingerprint: 'fp-1',
      },
      {
        record: makeRecord({ id: 'ulid-2-tamper', message: 'Tampered', fields: { nodeId: 'host_1', tenantId: 'ns1' } }),
        tenantId: 'ns1',
        nodeId: 'host_1',
        clientEventId: 'evt-2',
        payloadFingerprint: 'fp-2-different',
      },
      {
        record: makeRecord({ id: 'ulid-3', message: 'Fresh', fields: { nodeId: 'host_1', tenantId: 'ns1' } }),
        tenantId: 'ns1',
        nodeId: 'host_1',
        clientEventId: 'evt-3',
        payloadFingerprint: 'fp-3',
      },
    ]);
    expect(second.duplicates).toEqual(['evt-1']);
    expect(second.conflicts).toEqual(['evt-2']);
    expect(second.accepted.map((r) => r.id)).toEqual(['ulid-3']);
    expect(second.accepted[0]!.fields._commitSeq as number).toBeGreaterThan(seq2);

    const replay = await persistence.queryAfterSeq(seq1, { nodeId: 'host_1', tenantId: 'ns1' }, 50);
    expect(replay.map((r) => r.id)).toEqual(['ulid-2', 'ulid-3']);
  });

  // case: S-421.4
  it('supports combined filters (nodeId + traceId + levels) directly in storage query', async () => {
    await persistence.ingestCommittedBatch([
      {
        record: makeRecord({ id: 'c1', level: 'info', fields: { nodeId: 'host_a', projectId: 'p1', traceId: 't1' } }),
        tenantId: 'ns1',
        nodeId: 'host_a',
        clientEventId: 'c1',
        payloadFingerprint: 'c1',
      },
      {
        record: makeRecord({ id: 'c2', level: 'error', fields: { nodeId: 'host_a', projectId: 'p1', traceId: 't1' } }),
        tenantId: 'ns1',
        nodeId: 'host_a',
        clientEventId: 'c2',
        payloadFingerprint: 'c2',
      },
      {
        record: makeRecord({ id: 'c3', level: 'error', fields: { nodeId: 'host_b', projectId: 'p1', traceId: 't1' } }),
        tenantId: 'ns1',
        nodeId: 'host_b',
        clientEventId: 'c3',
        payloadFingerprint: 'c3',
      },
    ]);
    const res = await persistence.query({
      nodeId: 'host_a',
      traceId: 't1',
      levels: ['error', 'fatal'],
    });
    expect(res.total).toBe(1);
    expect(res.logs[0]!.id).toBe('c2');
  });

  it('short-circuits queryAfterSeq when caught up and returns newly committed rows immediately', async () => {
    const initial = await persistence.ingestCommittedBatch([
      {
        record: makeRecord({ id: 'sc-1', message: 'One', fields: { projectId: 'p-sc' } }),
        tenantId: 'ns1',
        nodeId: 'host_sc',
        clientEventId: 'sc-1',
        payloadFingerprint: 'sc-1',
      },
    ]);
    const latestSeq = initial.accepted[0]!.fields._commitSeq as number;

    const findSpy = vi.spyOn(docs, 'find');
    const idleResult = await persistence.queryAfterSeq(latestSeq, { projectId: 'p-sc' }, 50);
    expect(idleResult).toEqual([]);
    // Only log_meta counter lookup should execute; doc_logs must not be queried.
    const logTableCalls = findSpy.mock.calls.filter(([coll]) => coll === 'node_logs_test');
    expect(logTableCalls).toHaveLength(0);
    findSpy.mockRestore();

    await persistence.ingestCommittedBatch([
      {
        record: makeRecord({ id: 'sc-2', message: 'Two', fields: { projectId: 'p-sc' } }),
        tenantId: 'ns1',
        nodeId: 'host_sc',
        clientEventId: 'sc-2',
        payloadFingerprint: 'sc-2',
      },
    ]);
    const nextResult = await persistence.queryAfterSeq(latestSeq, { projectId: 'p-sc' }, 50);
    expect(nextResult.map((r) => r.id)).toEqual(['sc-2']);
  });

  it('registers composite indexes for log stream and retention queries', async () => {
    const localDocs = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    const ensureSpy = vi.spyOn(localDocs, 'ensureCollection');
    const localPersistence = new DocumentLogPersistence({
      documentDatabase: localDocs,
      collection: 'idx_logs_test',
      batchSize: 10,
      flushInterval: 60_000,
      retentionOwner: false,
    });
    try {
      await localPersistence.getLatestCommitSeq();
      expect(ensureSpy).toHaveBeenCalledWith(
        'idx_logs_test',
        expect.objectContaining({
          indexes: expect.arrayContaining([
            { path: ['fields.projectId', 'commitSeq'] },
            { path: ['fields.nodeId', 'commitSeq'] },
            { path: ['fields.projectId', 'timestamp'] },
            { path: ['level', 'timestamp'] },
          ]),
        }),
      );
    } finally {
      await localPersistence.close();
      await localDocs.close();
    }
  });
});
