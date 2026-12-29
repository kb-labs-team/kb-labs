import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  EventInboxStore,
  WAIT_FORWARD_OBLIGATIONS_COLLECTION,
  WaitForwardStore,
  extractEventCorrelationKey,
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

  it('persists and exposes optional receivedAtMs on enqueued obligations', async () => {
    const now = 1_700_000_005_000;
    const originalReceivedAtMs = 1_700_000_000_123;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new WaitForwardStore({ docs, now: () => now });

    const { obligation } = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventId: 'evt_received_at',
      eventType: 'deploy.approved',
      correlationKey: 'corr-received',
      receivedAtMs: originalReceivedAtMs,
    });

    expect(obligation.receivedAtMs).toBe(originalReceivedAtMs);
    expect((await store.getById(obligation.obligationId))?.receivedAtMs).toBe(originalReceivedAtMs);
    expect((await store.list({ eventId: 'evt_received_at' }))[0]?.receivedAtMs).toBe(
      originalReceivedAtMs,
    );
    expect((await store.listDue(now))[0]?.receivedAtMs).toBe(originalReceivedAtMs);

    const withoutTs = await store.enqueue({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventId: 'evt_no_received_at',
      eventType: 'deploy.approved',
      correlationKey: 'corr-none',
    });
    expect(withoutTs.obligation.receivedAtMs).toBeUndefined();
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

  it('unifies pre-arrival query correlation matching with extractEventCorrelationKey precedence (P0-5-B)', async () => {
    const docs = createInMemoryDocumentDatabase();
    const inbox = new EventInboxStore({ docs });

    const event = {
      id: 'evt_corr_precedence',
      type: 'deploy.approved',
      source: 'conn:gh-a',
      occurredAt: '2026-12-26T00:00:00.000Z',
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      correlationId: 'req-1',
      data: { correlationKey: 'business-1', approvedBy: 'alice' },
    };

    expect(extractEventCorrelationKey(event)).toBe('business-1');

    const ingested = await inbox.ingestEvent({
      event,
      dedupKey: 'corr:precedence:1',
    });
    if (ingested.status !== 'accepted') {
      throw new Error('Expected accepted event');
    }

    // Matches semantic data.correlationKey ('business-1')
    const semanticMatches = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventType: 'deploy.approved',
      correlationKey: 'business-1',
    });
    expect(semanticMatches).toHaveLength(1);
    expect(semanticMatches[0]?.eventId).toBe(ingested.eventId);
    expect(semanticMatches[0]?.correlationKey).toBe('business-1');

    // Does NOT match shadowed transport-level correlationId ('req-1')
    const transportMatches = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventType: 'deploy.approved',
      correlationKey: 'req-1',
    });
    expect(transportMatches).toHaveLength(0);
  });

  // case: S-440.8
  it('ranks normalized event.correlationKey above transport correlationId and subject while honoring explicit data.correlationKey', async () => {
    const docs = createInMemoryDocumentDatabase();
    const inbox = new EventInboxStore({ docs });
    const headSha = 'a'.repeat(40);

    const normalizedEvent = {
      id: 'evt_corr_normalized',
      type: 'workflow_run.completed',
      source: 'conn:gh-a',
      occurredAt: '2026-12-26T00:00:00.000Z',
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      correlationId: 'req-99',
      correlationKey: headSha,
      subject: 'fallback-subject',
      data: { workflow_run: { head_sha: headSha } },
    };
    expect(extractEventCorrelationKey(normalizedEvent)).toBe(headSha);

    const ingested = await inbox.ingestEvent({
      event: normalizedEvent,
      dedupKey: 'corr:norm:1',
    });
    if (ingested.status !== 'accepted') {
      throw new Error('Expected accepted event');
    }

    const bySha = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventType: 'workflow_run.completed',
      correlationKey: headSha,
    });
    expect(bySha).toHaveLength(1);
    expect(bySha[0]?.correlationKey).toBe(headSha);

    const byTransport = await inbox.findRecentEvents({
      tenantId: 'tenant-1',
      projectId: 'proj_a',
      eventType: 'workflow_run.completed',
      correlationKey: 'req-99',
    });
    expect(byTransport).toHaveLength(0);

    // Explicit data.correlationKey still overrides event.correlationKey
    expect(
      extractEventCorrelationKey({
        ...normalizedEvent,
        data: { correlationKey: 'explicit-override', workflow_run: { head_sha: headSha } },
      }),
    ).toBe('explicit-override');
  });
});

describe('EventInboxStore.beforeMarkReconciled crash-safe ordering (P0-5-C)', () => {
  it('keeps event pending if beforeMarkReconciled fails and guarantees durable obligation before fanoutState becomes complete', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const inbox1 = new EventInboxStore({ docs, now: () => now });
    const waitStore1 = new WaitForwardStore({ docs, now: () => now });

    const ingested = await inbox1.ingestEvent({
      event: {
        id: 'evt_crash_window',
        type: 'deploy.approved',
        source: 'conn:gh-a',
        occurredAt: new Date(now).toISOString(),
        tenantId: 'tenant-1',
        projectId: 'proj_a',
        data: { correlationKey: 'biz-42' },
      },
      dedupKey: 'crash:window:1',
    });
    if (ingested.status !== 'accepted') {
      throw new Error('Expected accepted event');
    }

    // 1. Failure inside beforeMarkReconciled BEFORE persisting obligation leaves fanoutState === 'pending'
    await expect(
      inbox1.sweep({
        workerId: 'worker-1',
        leaseMs: 30_000,
        now,
        resolveSubscriptions: () => [],
        beforeMarkReconciled: async () => {
          throw new Error('transient DB error before enqueue');
        },
      }),
    ).rejects.toThrow('transient DB error before enqueue');

    expect((await inbox1.getEvent(ingested.eventId))?.fanoutState).toBe('pending');
    expect(await waitStore1.list({ eventId: ingested.eventId })).toHaveLength(0);

    // 2. Crash AFTER persisting obligation inside beforeMarkReconciled (before fanoutState flips)
    const inbox2 = new EventInboxStore({ docs, now: () => now });
    const waitStore2 = new WaitForwardStore({ docs, now: () => now });
    await expect(
      inbox2.sweep({
        workerId: 'worker-2',
        leaseMs: 30_000,
        now,
        resolveSubscriptions: () => [],
        beforeMarkReconciled: async (event, eventId, receivedAtMs) => {
          const correlationKey = extractEventCorrelationKey(event)!;
          await waitStore2.enqueue({
            tenantId: event.tenantId,
            projectId: event.projectId!,
            eventId,
            eventType: event.type,
            correlationKey,
            payload: event.data,
            receivedAtMs,
            now,
          });
          throw new Error('simulated process crash after enqueue before mark reconciled');
        },
      }),
    ).rejects.toThrow('simulated process crash after enqueue before mark reconciled');

    // Inbox is STILL pending AND obligation is ALREADY durable in waitForwardStore
    expect((await inbox2.getEvent(ingested.eventId))?.fanoutState).toBe('pending');
    const persistedAfterCrash = await waitStore2.list({ eventId: ingested.eventId });
    expect(persistedAfterCrash).toHaveLength(1);
    expect(persistedAfterCrash[0]).toMatchObject({
      status: 'pending',
      projectId: 'proj_a',
      correlationKey: 'biz-42',
      receivedAtMs: now,
    });

    // 3. Fresh stores over the same DB after restart retry idempotently -> 0 duplicate obligations, event completes
    const inbox3 = new EventInboxStore({ docs, now: () => now });
    const waitStore3 = new WaitForwardStore({ docs, now: () => now });
    let capturedReceivedAtMs: number | undefined;
    const swept = await inbox3.sweep({
      workerId: 'worker-3',
      leaseMs: 30_000,
      now: now + 5_000,
      resolveSubscriptions: () => [],
      beforeMarkReconciled: async (event, eventId, receivedAtMs) => {
        capturedReceivedAtMs = receivedAtMs;
        const correlationKey = extractEventCorrelationKey(event)!;
        await waitStore3.enqueue({
          tenantId: event.tenantId,
          projectId: event.projectId!,
          eventId,
          eventType: event.type,
          correlationKey,
          payload: event.data,
          receivedAtMs,
          now: now + 5_000,
        });
      },
    });
    expect(capturedReceivedAtMs).toBe(now);
    expect(swept.reconciledEventIds).toEqual([ingested.eventId]);
    expect((await inbox3.getEvent(ingested.eventId))?.fanoutState).toBe('complete');

    // Even if the process crashes right after sweep() before HTTP delivery, a fresh WaitForwardStore sees the due obligation
    const waitStoreRestart = new WaitForwardStore({ docs, now: () => now });
    const due = await waitStoreRestart.listDue(now + 5_000);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      eventId: ingested.eventId,
      projectId: 'proj_a',
      correlationKey: 'biz-42',
      receivedAtMs: now,
      status: 'pending',
    });
  });
});
