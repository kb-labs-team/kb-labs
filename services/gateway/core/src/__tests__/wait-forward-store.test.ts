import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  EventInboxStore,
  WAIT_FORWARD_OBLIGATIONS_COLLECTION,
  WaitForwardStore,
} from '../index.js';

describe('WaitForwardStore (P0-5-C)', () => {
  it('deduplicates obligations by eventId:projectId, retries with exponential backoff, and expires after maxAttempts', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new WaitForwardStore({
      docs,
      now: () => now,
      defaultMaxAttempts: 3,
      defaultBaseBackoffMs: 1_000,
      defaultMaxBackoffMs: 10_000,
      defaultTtlMs: 60_000,
    });

    const first = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventId: 'evt_1',
      eventType: 'github.workflow_run.completed',
      correlationKey: 'run-123',
      payload: { conclusion: 'success' },
    });
    expect(first.created).toBe(true);
    expect(first.obligation.status).toBe('pending');
    expect(first.obligation.attempts).toBe(0);

    // Re-enqueuing same eventId + projectId is idempotent
    const dup = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventId: 'evt_1',
      eventType: 'github.workflow_run.completed',
      correlationKey: 'run-123',
    });
    expect(dup.created).toBe(false);
    expect(dup.obligation.obligationId).toBe(first.obligation.obligationId);

    // Different projectId creates a distinct obligation
    const otherProject = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_b',
      eventId: 'evt_1',
      eventType: 'github.workflow_run.completed',
      correlationKey: 'run-123',
    });
    expect(otherProject.created).toBe(true);
    expect(otherProject.obligation.obligationId).not.toBe(first.obligation.obligationId);
    expect(await docs.count(WAIT_FORWARD_OBLIGATIONS_COLLECTION, {})).toBe(2);

    // Attempt 1 fails -> backoff 1s
    const f1 = await store.markFailed(first.obligation.obligationId, 'ECONNREFUSED', now);
    expect(f1).toMatchObject({
      status: 'pending',
      attempts: 1,
      nextAttemptAt: now + 1_000,
      lastError: 'ECONNREFUSED',
    });
    expect((await store.listDue(now)).map((o) => o.obligationId)).toEqual([
      otherProject.obligation.obligationId,
    ]);

    // Attempt 2 due after 1s -> fails -> backoff 2s
    now += 1_000;
    expect((await store.listDue(now)).map((o) => o.obligationId)).toContain(
      first.obligation.obligationId,
    );
    const f2 = await store.markFailed(first.obligation.obligationId, 'HTTP 503', now);
    expect(f2).toMatchObject({
      status: 'pending',
      attempts: 2,
      nextAttemptAt: now + 2_000,
      lastError: 'HTTP 503',
    });

    // Attempt 3 fails -> reaches maxAttempts -> expired
    now += 2_000;
    const f3 = await store.markFailed(first.obligation.obligationId, 'HTTP 503', now);
    expect(f3).toMatchObject({
      status: 'expired',
      attempts: 3,
      lastError: 'HTTP 503',
    });

    // otherProject succeeds -> delivered, and a late failure cannot revert it
    const delivered = await store.markDelivered(otherProject.obligation.obligationId, now);
    expect(delivered?.status).toBe('delivered');
    expect(delivered?.lastError).toBeUndefined();
    expect(await store.markFailed(otherProject.obligation.obligationId, 'late timeout', now)).toBeNull();
    expect((await store.getById(otherProject.obligation.obligationId))?.status).toBe('delivered');
  });

  it('expires overdue pending obligations via expireOverdue', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new WaitForwardStore({ docs, now: () => now, defaultTtlMs: 5_000 });

    const { obligation } = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventId: 'evt_ttl',
      eventType: 'deploy.approved',
      correlationKey: 'corr-1',
    });

    now += 5_000;
    expect(await store.expireOverdue(now)).toBe(1);
    expect((await store.getById(obligation.obligationId))?.status).toBe('expired');
    expect(await store.listDue(now)).toHaveLength(0);
  });
});

describe('EventInboxStore.findRecentEvents authorized projectless routing (P0-5-B)', () => {
  it('matches projectless events only when event.source is in allowedSources and fails closed otherwise', async () => {
    const docs = createInMemoryDocumentDatabase();
    const inbox = new EventInboxStore({ docs });

    const projectless = await inbox.ingestEvent({
      event: {
        id: 'evt_pl_a',
        type: 'github.workflow_run.completed',
        source: 'conn:gh-a',
        occurredAt: '2026-12-26T00:00:00.000Z',
        tenantId: 'tenant-1',
        correlationId: 'run-42',
        data: { conclusion: 'success' },
      },
      dedupKey: 'pl:a',
    });
    const projectBound = await inbox.ingestEvent({
      event: {
        id: 'evt_pb_b',
        type: 'github.workflow_run.completed',
        source: 'conn:gh-b',
        occurredAt: '2026-12-26T00:00:00.000Z',
        tenantId: 'tenant-1',
        projectId: 'proj_b',
        correlationId: 'run-42',
        data: { conclusion: 'failure' },
      },
      dedupKey: 'pb:b',
    });
    if (projectless.status !== 'accepted' || projectBound.status !== 'accepted') {
      throw new Error('Expected accepted events');
    }

    // Fail closed when allowedSources is omitted
    expect(
      await inbox.findRecentEvents({
        tenantId: 'tenant-1',
        projectId: 'proj_a',
        eventType: 'github.workflow_run.completed',
        correlationKey: 'run-42',
      }),
    ).toEqual([]);

    // Project A with allowedSources=['conn:gh-a'] sees ONLY its projectless webhook
    const projAMatches = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      allowedSources: new Set(['conn:gh-a']),
      eventType: 'github.workflow_run.completed',
      correlationKey: 'run-42',
    });
    expect(projAMatches).toHaveLength(1);
    expect(projAMatches[0]?.eventId).toBe(projectless.eventId);
    expect(projAMatches[0]?.projectId).toBe('proj_a');

    // Project B with allowedSources=['conn:gh-b'] sees ONLY its own project-bound event
    const projBMatches = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_b',
      allowedSources: new Set(['conn:gh-b']),
      eventType: 'github.workflow_run.completed',
      correlationKey: 'run-42',
    });
    expect(projBMatches).toHaveLength(1);
    expect(projBMatches[0]?.eventId).toBe(projectBound.eventId);
    expect(projBMatches[0]?.projectId).toBe('proj_b');
  });
});
