import { describe, expect, it } from 'vitest';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  ExecutionMeteringJournal,
  MAX_METERING_METADATA_BYTES,
  MAX_METERING_METADATA_KEYS,
  METERING_EVENTS_COLLECTION,
  MeteringIdempotencyConflictError,
  type MeterKind,
  type MeteringEvent,
  type ProjectUsageSummary,
} from '../metering-journal.js';

describe('ExecutionMeteringJournal', () => {
  it('records events for all three meter kinds with control-plane source attribution', async () => {
    let now = 1_700_000_000_000;
    const journal = new ExecutionMeteringJournal({ now: () => now++ });

    const active = await journal.recordEvent({
      idempotencyKey: 'evt-active-1',
      tenantId: 'ten-acme',
      projectId: 'prj_01JXYZ00000000000000000001',
      kind: 'node-active-seconds',
      quantity: 42.5,
      leaseId: 'lease-1',
      taskId: 'task-1',
    });

    const storage = await journal.recordEvent({
      idempotencyKey: 'evt-storage-1',
      tenantId: 'ten-acme',
      projectId: 'prj_01JXYZ00000000000000000001',
      kind: 'sleeping-storage-gb-hour',
      quantity: 12.25,
    });

    const tokens = await journal.recordEvent({
      idempotencyKey: 'evt-tokens-1',
      tenantId: 'ten-acme',
      projectId: 'prj_01JXYZ00000000000000000001',
      kind: 'llm-tokens',
      quantity: 1500,
      metadata: { model: 'claude-sonnet', direction: 'total' },
    });

    const kinds: MeterKind[] = [active.kind, storage.kind, tokens.kind];
    expect(kinds).toEqual([
      'node-active-seconds',
      'sleeping-storage-gb-hour',
      'llm-tokens',
    ]);
    expect(active.source).toBe('control-plane');
    expect(active.recordedAtMs).toBe(1_700_000_000_000);
    expect(active.leaseId).toBe('lease-1');
    expect(active.taskId).toBe('task-1');
    expect(storage.source).toBe('control-plane');
    expect(tokens.metadata).toEqual({ model: 'claude-sonnet', direction: 'total' });
    expect(new Set([active.eventId, storage.eventId, tokens.eventId]).size).toBe(3);

    const summary: ProjectUsageSummary = await journal.summarizeProjectUsage({
      tenantId: 'ten-acme',
      projectId: 'prj_01JXYZ00000000000000000001',
    });
    expect(summary).toEqual({
      tenantId: 'ten-acme',
      projectId: 'prj_01JXYZ00000000000000000001',
      totals: {
        'node-active-seconds': 42.5,
        'sleeping-storage-gb-hour': 12.25,
        'llm-tokens': 1500,
      },
      eventCount: 3,
    });
  });

  it('rejects empty tenantId, projectId, idempotencyKey and negative/NaN/Infinity quantities', async () => {
    const journal = new ExecutionMeteringJournal();

    const base = {
      idempotencyKey: 'valid-key',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      kind: 'llm-tokens' as const,
      quantity: 10,
    };

    await expect(journal.recordEvent({ ...base, tenantId: '' })).rejects.toThrow(/tenantId/i);
    await expect(journal.recordEvent({ ...base, tenantId: '   ' })).rejects.toThrow(/tenantId/i);
    await expect(journal.recordEvent({ ...base, projectId: '' })).rejects.toThrow(/projectId/i);
    await expect(journal.recordEvent({ ...base, projectId: '\t\n' })).rejects.toThrow(/projectId/i);
    await expect(journal.recordEvent({ ...base, idempotencyKey: '' })).rejects.toThrow(
      /idempotencyKey/i,
    );
    await expect(journal.recordEvent({ ...base, idempotencyKey: '  ' })).rejects.toThrow(
      /idempotencyKey/i,
    );

    await expect(journal.recordEvent({ ...base, quantity: -0.01 })).rejects.toThrow(/quantity/i);
    await expect(journal.recordEvent({ ...base, quantity: Number.NaN })).rejects.toThrow(
      /quantity/i,
    );
    await expect(
      journal.recordEvent({ ...base, quantity: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(/quantity/i);
    await expect(
      journal.recordEvent({ ...base, quantity: Number.NEGATIVE_INFINITY }),
    ).rejects.toThrow(/quantity/i);
  });

  it('deduplicates identical retries scoped by (tenantId, projectId, idempotencyKey) and rejects conflicting payloads', async () => {
    const journal = new ExecutionMeteringJournal({ now: () => 5_000 });

    const first: MeteringEvent = await journal.recordEvent({
      idempotencyKey: 'idem-123',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      kind: 'llm-tokens',
      quantity: 250,
    });

    const exactRetry: MeteringEvent = await journal.recordEvent({
      idempotencyKey: 'idem-123',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      kind: 'llm-tokens',
      quantity: 250,
    });
    expect(exactRetry).toEqual(first);

    // Same idempotencyKey under a different tenant or project is independent
    const otherTenant = await journal.recordEvent({
      idempotencyKey: 'idem-123',
      tenantId: 'ten-2',
      projectId: 'prj_1',
      kind: 'llm-tokens',
      quantity: 999,
    });
    expect(otherTenant.eventId).not.toBe(first.eventId);

    const otherProject = await journal.recordEvent({
      idempotencyKey: 'idem-123',
      tenantId: 'ten-1',
      projectId: 'prj_2',
      kind: 'llm-tokens',
      quantity: 500,
    });
    expect(otherProject.eventId).not.toBe(first.eventId);

    // Conflicting quantity / kind / recordedAtMs for same scope throws MeteringIdempotencyConflictError
    await expect(
      journal.recordEvent({
        idempotencyKey: 'idem-123',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        kind: 'llm-tokens',
        quantity: 9999,
      }),
    ).rejects.toThrow(MeteringIdempotencyConflictError);

    await expect(
      journal.recordEvent({
        idempotencyKey: 'idem-123',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        kind: 'node-active-seconds',
        quantity: 250,
      }),
    ).rejects.toThrow(MeteringIdempotencyConflictError);

    await expect(
      journal.recordEvent({
        idempotencyKey: 'idem-123',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        kind: 'llm-tokens',
        quantity: 250,
        recordedAtMs: 9_999,
      }),
    ).rejects.toThrow(MeteringIdempotencyConflictError);

    const summary = await journal.summarizeProjectUsage({
      tenantId: 'ten-1',
      projectId: 'prj_1',
    });
    expect(summary.totals['llm-tokens']).toBe(250);
    expect(summary.eventCount).toBe(1);
  });

  it('bounds metadata key count and serialized byte size', async () => {
    const journal = new ExecutionMeteringJournal();
    const tooManyKeys: Record<string, string> = {};
    for (let i = 0; i < MAX_METERING_METADATA_KEYS + 1; i++) {
      tooManyKeys[`k${i}`] = 'v';
    }
    await expect(
      journal.recordEvent({
        idempotencyKey: 'meta-keys',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        kind: 'llm-tokens',
        quantity: 1,
        metadata: tooManyKeys,
      }),
    ).rejects.toThrow(/metadata/i);

    await expect(
      journal.recordEvent({
        idempotencyKey: 'meta-bytes',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        kind: 'llm-tokens',
        quantity: 1,
        metadata: { blob: 'x'.repeat(MAX_METERING_METADATA_BYTES) },
      }),
    ).rejects.toThrow(/metadata/i);
  });

  it('supports limit and offset pagination on summarizeProjectUsage and listProjectEvents', async () => {
    const docs = createInMemoryDocumentDatabase();
    const journal = new ExecutionMeteringJournal({ docs });

    for (let i = 0; i < 5; i++) {
      await journal.recordEvent({
        idempotencyKey: `pg-${i}`,
        tenantId: 'ten-pg',
        projectId: 'prj-pg',
        kind: 'llm-tokens',
        quantity: (i + 1) * 10,
        recordedAtMs: 1_000 + i * 100,
      });
    }

    const page = await journal.listProjectEvents({
      tenantId: 'ten-pg',
      projectId: 'prj-pg',
      offset: 1,
      limit: 2,
    });
    expect(page.map((e) => e.quantity)).toEqual([20, 30]);

    const summaryPage = await journal.summarizeProjectUsage({
      tenantId: 'ten-pg',
      projectId: 'prj-pg',
      offset: 1,
      limit: 2,
    });
    expect(summaryPage.totals['llm-tokens']).toBe(50);
    expect(summaryPage.eventCount).toBe(2);
  });

  it('caps lease compute billing strictly at control-plane elapsed seconds and accepts lower node reports', async () => {
    const journal = new ExecutionMeteringJournal();

    // Node over-reports 60s on a 10s lease -> capped strictly at 10s
    const capped = await journal.recordLeaseComputeUsage({
      idempotencyKey: 'lease-over-report',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      leaseId: 'lease-a',
      taskId: 'task-a',
      leasedAtMs: 1_000,
      completedAtMs: 11_000,
      nodeReportedActiveMs: 60_000,
    });
    expect(capped.kind).toBe('node-active-seconds');
    expect(capped.quantity).toBe(10);
    expect(capped.recordedAtMs).toBe(11_000);
    expect(capped.source).toBe('control-plane');
    expect(capped.leaseId).toBe('lease-a');
    expect(capped.taskId).toBe('task-a');

    // Node under-reports 4.5s on a 10s lease -> accepted as 4.5s
    const lower = await journal.recordLeaseComputeUsage({
      idempotencyKey: 'lease-lower-report',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      leaseId: 'lease-b',
      leasedAtMs: 20_000,
      completedAtMs: 30_000,
      nodeReportedActiveMs: 4_500,
    });
    expect(lower.quantity).toBe(4.5);

    // Omitted node report -> billed at full control-plane elapsed time (5s)
    const elapsedOnly = await journal.recordLeaseComputeUsage({
      idempotencyKey: 'lease-no-report',
      tenantId: 'ten-1',
      projectId: 'prj_1',
      leaseId: 'lease-c',
      leasedAtMs: 40_000,
      completedAtMs: 45_000,
    });
    expect(elapsedOnly.quantity).toBe(5);

    // Rejects completedAtMs < leasedAtMs
    await expect(
      journal.recordLeaseComputeUsage({
        idempotencyKey: 'lease-invalid-window',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        leaseId: 'lease-d',
        leasedAtMs: 50_000,
        completedAtMs: 49_999,
      }),
    ).rejects.toThrow(/completedAtMs/i);

    // Rejects negative / non-finite nodeReportedActiveMs
    await expect(
      journal.recordLeaseComputeUsage({
        idempotencyKey: 'lease-negative-report',
        tenantId: 'ten-1',
        projectId: 'prj_1',
        leaseId: 'lease-e',
        leasedAtMs: 50_000,
        completedAtMs: 55_000,
        nodeReportedActiveMs: -1,
      }),
    ).rejects.toThrow(/nodeReportedActiveMs/i);

    const summary = await journal.summarizeProjectUsage({
      tenantId: 'ten-1',
      projectId: 'prj_1',
    });
    expect(summary.totals['node-active-seconds']).toBe(19.5);
    expect(summary.eventCount).toBe(3);
  });

  it('filters summarizeProjectUsage by tenantId, projectId, and inclusive [fromMs, toMs] window with tenant isolation', async () => {
    const journal = new ExecutionMeteringJournal();

    await journal.recordEvent({
      idempotencyKey: 'w-1',
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      kind: 'node-active-seconds',
      quantity: 10,
      recordedAtMs: 1_000,
    });
    await journal.recordEvent({
      idempotencyKey: 'w-2',
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      kind: 'node-active-seconds',
      quantity: 20,
      recordedAtMs: 2_000,
    });
    await journal.recordEvent({
      idempotencyKey: 'w-3',
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      kind: 'llm-tokens',
      quantity: 500,
      recordedAtMs: 3_000,
    });
    await journal.recordEvent({
      idempotencyKey: 'w-4',
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      kind: 'sleeping-storage-gb-hour',
      quantity: 99,
      recordedAtMs: 4_000,
    });
    // Same projectId under a different tenant must NEVER leak
    await journal.recordEvent({
      idempotencyKey: 'w-other-tenant',
      tenantId: 'ten-b',
      projectId: 'prj_shared_name',
      kind: 'llm-tokens',
      quantity: 10_000,
      recordedAtMs: 2_000,
    });
    // Same tenant, different project
    await journal.recordEvent({
      idempotencyKey: 'w-other-project',
      tenantId: 'ten-a',
      projectId: 'prj_other',
      kind: 'node-active-seconds',
      quantity: 777,
      recordedAtMs: 2_000,
    });

    const windowed = await journal.summarizeProjectUsage({
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      fromMs: 2_000,
      toMs: 3_000,
    });
    expect(windowed).toEqual({
      tenantId: 'ten-a',
      projectId: 'prj_shared_name',
      fromMs: 2_000,
      toMs: 3_000,
      totals: {
        'node-active-seconds': 20,
        'sleeping-storage-gb-hour': 0,
        'llm-tokens': 500,
      },
      eventCount: 2,
    });

    const tenantB = await journal.summarizeProjectUsage({
      tenantId: 'ten-b',
      projectId: 'prj_shared_name',
    });
    expect(tenantB).toEqual({
      tenantId: 'ten-b',
      projectId: 'prj_shared_name',
      totals: {
        'node-active-seconds': 0,
        'sleeping-storage-gb-hour': 0,
        'llm-tokens': 10_000,
      },
      eventCount: 1,
    });
  });

  it('persists events durably in IDocumentDatabase across journal instances with idempotency deduplication', async () => {
    const docs = createInMemoryDocumentDatabase();
    const journalBeforeRestart = new ExecutionMeteringJournal({ docs, now: () => 10_000 });

    const first = await journalBeforeRestart.recordEvent({
      idempotencyKey: 'durable-1',
      tenantId: 'ten-durable',
      projectId: 'prj_durable',
      kind: 'sleeping-storage-gb-hour',
      quantity: 8,
    });
    await journalBeforeRestart.recordLeaseComputeUsage({
      idempotencyKey: 'durable-2',
      tenantId: 'ten-durable',
      projectId: 'prj_durable',
      leaseId: 'lease-durable',
      leasedAtMs: 10_000,
      completedAtMs: 25_000,
      nodeReportedActiveMs: 100_000,
    });

    // Confirm events are stored in the canonical collection
    const storedCount = await docs.count<BaseDocument & { tenantId: string }>(
      METERING_EVENTS_COLLECTION,
      { tenantId: { $eq: 'ten-durable' } },
    );
    expect(storedCount).toBe(2);

    // Simulate Control-Plane restart with a new journal sharing the same IDocumentDatabase
    const journalAfterRestart = new ExecutionMeteringJournal({ docs, now: () => 30_000 });

    const duplicate = await journalAfterRestart.recordEvent({
      idempotencyKey: 'durable-1',
      tenantId: 'ten-durable',
      projectId: 'prj_durable',
      kind: 'sleeping-storage-gb-hour',
      quantity: 8,
    });
    expect(duplicate).toEqual(first);

    await expect(
      journalAfterRestart.recordEvent({
        idempotencyKey: 'durable-1',
        tenantId: 'ten-durable',
        projectId: 'prj_durable',
        kind: 'sleeping-storage-gb-hour',
        quantity: 999,
      }),
    ).rejects.toThrow(MeteringIdempotencyConflictError);

    const summary = await journalAfterRestart.summarizeProjectUsage({
      tenantId: 'ten-durable',
      projectId: 'prj_durable',
      fromMs: 10_000,
      toMs: 25_000,
    });
    expect(summary).toEqual({
      tenantId: 'ten-durable',
      projectId: 'prj_durable',
      fromMs: 10_000,
      toMs: 25_000,
      totals: {
        'node-active-seconds': 15,
        'sleeping-storage-gb-hour': 8,
        'llm-tokens': 0,
      },
      eventCount: 2,
    });

    const countAfterDedup = await docs.count(METERING_EVENTS_COLLECTION, {});
    expect(countAfterDedup).toBe(2);
  });

  it('serializes concurrent identical recordEvent writes so only 1 event is stored with identical eventId', async () => {
    const inMemoryJournal = new ExecutionMeteringJournal({ now: () => 42_000 });
    const eventInput = {
      idempotencyKey: 'concurrent-idem-1',
      tenantId: 'ten-race',
      projectId: 'prj-race',
      kind: 'llm-tokens' as const,
      quantity: 128,
    };

    const [a, b] = await Promise.all([
      inMemoryJournal.recordEvent(eventInput),
      inMemoryJournal.recordEvent(eventInput),
    ]);
    expect(a.eventId).toBe(b.eventId);
    expect(a).toEqual(b);

    const listed = await inMemoryJournal.listProjectEvents({
      tenantId: 'ten-race',
      projectId: 'prj-race',
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.eventId).toBe(a.eventId);

    // Also verify with IDocumentDatabase backend
    const docs = createInMemoryDocumentDatabase();
    const docJournal = new ExecutionMeteringJournal({ docs, now: () => 42_000 });
    const [d1, d2] = await Promise.all([
      docJournal.recordEvent(eventInput),
      docJournal.recordEvent(eventInput),
    ]);
    expect(d1.eventId).toBe(d2.eventId);
    expect(await docs.count(METERING_EVENTS_COLLECTION, {})).toBe(1);
  });
});
