import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryDocumentDatabase,
  InMemoryEventBus,
} from '@kb-labs/core-platform/inmemory';
import type { IEventBus } from '@kb-labs/core-platform/adapters';
import {
  EVENTS_INGESTED_TOPIC,
  type PlatformEvent,
  type SubscriptionRecord,
} from '@kb-labs/gateway-contracts';
import {
  ConnectionStore,
  DEFAULT_SECRET_GRACE_WINDOW_MS,
} from '../connection-store.js';
import { EventInboxStore } from '../event-inbox-store.js';

function makeEvent(overrides: Partial<PlatformEvent> = {}): PlatformEvent {
  return {
    id: overrides.id ?? 'evt-gh-1',
    type: overrides.type ?? 'github.workflow_run.completed',
    source: overrides.source ?? 'conn:conn-gh-1',
    occurredAt: overrides.occurredAt ?? '2026-12-26T00:00:00.000Z',
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId,
    subject: overrides.subject,
    correlationId: overrides.correlationId,
    causationId: overrides.causationId,
    causationDepth: overrides.causationDepth,
    data: overrides.data ?? { conclusion: 'failure', repositoryId: '42' },
  };
}

function makeSubscription(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    subscriptionId: overrides.subscriptionId ?? 'sub-1',
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId ?? 'proj-1',
    enabled: overrides.enabled ?? true,
    source: overrides.source ?? 'conn:conn-gh-1',
    event: overrides.event ?? 'github.workflow_run.completed',
    workflowRef: overrides.workflowRef ?? 'workflows/ci-recover.yml@master',
    grantId: overrides.grantId ?? 'grant-1',
    concurrencyPolicy: overrides.concurrencyPolicy,
    maxAttempts: overrides.maxAttempts,
    ttlMs: overrides.ttlMs,
    deletedAt: overrides.deletedAt,
    match: overrides.match,
  };
}

describe('ConnectionStore', () => {
  // case: S-440.2
  it('supports durable CRUD and 24h dual-secret grace rotation with constant-time verification', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new ConnectionStore({ docs, now: () => now });

    const created = await store.create({
      connectionId: 'conn-gh-1',
      tenantId: 'tenant-1',
      provider: 'github',
      auth: { type: 'hmac', header: 'x-hub-signature-256', prefix: 'sha256=' },
      currentSecret: 'secret-v1-alpha',
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      replayWindowSec: 300,
      requireBodyHashCheck: true,
      sourceBindings: { installationId: 'inst-9', repositoryIds: ['42'] },
    });

    expect(created.connectionId).toBe('conn-gh-1');
    expect(created.enabled).toBe(true);
    expect(await store.getById('conn-gh-1')).toEqual(created);
    expect(await store.listByTenant('tenant-1')).toHaveLength(1);

    // Current secret verifies
    const v1Check = await store.verifySecret('conn-gh-1', 'secret-v1-alpha');
    expect(v1Check.valid).toBe(true);
    expect(v1Check.matched).toBe('current');

    // Wrong secret (including different length) fails closed
    expect((await store.verifySecret('conn-gh-1', 'short')).valid).toBe(false);
    expect((await store.verifySecret('conn-gh-1', 'secret-v1-alpha-extra')).valid).toBe(false);

    // Rotate secret with default 24h grace window
    now += 1_000;
    const rotated = await store.rotateSecret('conn-gh-1', 'secret-v2-beta');
    expect(rotated.currentSecret).toBe('secret-v2-beta');
    expect(rotated.previousSecret).toBe('secret-v1-alpha');
    expect(rotated.previousExpiresAt).toBe(now + DEFAULT_SECRET_GRACE_WINDOW_MS);
    expect(store.isPreviousSecretValid(rotated, now)).toBe(true);

    // Both current and unexpired previous succeed
    expect(await store.verifySecret('conn-gh-1', 'secret-v2-beta')).toMatchObject({
      valid: true,
      matched: 'current',
    });
    expect(await store.verifySecret('conn-gh-1', 'secret-v1-alpha')).toMatchObject({
      valid: true,
      matched: 'previous',
    });

    // After grace window expires, previous secret is rejected while current still succeeds
    now += DEFAULT_SECRET_GRACE_WINDOW_MS;
    expect(store.isPreviousSecretValid(rotated, now)).toBe(false);
    expect((await store.verifySecret('conn-gh-1', 'secret-v1-alpha')).valid).toBe(false);
    expect(await store.verifySecret('conn-gh-1', 'secret-v2-beta')).toMatchObject({
      valid: true,
      matched: 'current',
    });

    // Delete hides connection from getById/listByTenant and rejects verification
    expect(await store.delete('conn-gh-1')).toBe(true);
    expect(await store.delete('conn-gh-1')).toBe(false);
    expect(await store.getById('conn-gh-1')).toBeNull();
    expect(await store.listByTenant('tenant-1')).toHaveLength(0);
    expect((await store.verifySecret('conn-gh-1', 'secret-v2-beta')).valid).toBe(false);
  });
});

describe('EventInboxStore', () => {
  // case: S-440.2
  it('does not burn dedupKey on pre-persist failure, deduplicates post-persist retries, and rejects spoofed body-hash replays', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new EventInboxStore({ docs });

    // Inject transient pre-persist DB failure on first insertOne call
    const originalInsertOne = docs.insertOne.bind(docs);
    const insertSpy = vi
      .spyOn(docs, 'insertOne')
      .mockRejectedValueOnce(new Error('sqlite busy: pre-persist failure'))
      .mockImplementation(originalInsertOne);

    const event = makeEvent();
    await expect(
      store.ingestEvent({
        event,
        dedupKey: 'conn:conn-gh-1:deliv-100',
        bodyHash: 'sha256:deadbeef',
        requireBodyHashCheck: true,
      }),
    ).rejects.toThrow('pre-persist failure');
    expect(insertSpy).toHaveBeenCalledTimes(1);

    // Retry with same dedupKey succeeds because failure never burned the key
    const accepted = await store.ingestEvent({
      event,
      dedupKey: 'conn:conn-gh-1:deliv-100',
      bodyHash: 'sha256:deadbeef',
      requireBodyHashCheck: true,
    });
    expect(accepted.status).toBe('accepted');
    if (accepted.status === 'replay_rejected' || accepted.status === 'conflict') {
      throw new Error('Expected accepted event');
    }

    // Duplicate delivery with same dedupKey returns duplicate with same eventId
    const duplicate = await store.ingestEvent({
      event,
      dedupKey: 'conn:conn-gh-1:deliv-100',
      bodyHash: 'sha256:deadbeef',
      requireBodyHashCheck: true,
    });
    expect(duplicate).toEqual({ status: 'duplicate', eventId: accepted.eventId });

    // Different dedupKey with same bodyHash for same source when requireBodyHashCheck=true is rejected
    const replay = await store.ingestEvent({
      event: makeEvent({ id: 'evt-gh-spoofed' }),
      dedupKey: 'conn:conn-gh-1:deliv-spoofed',
      bodyHash: 'sha256:deadbeef',
      requireBodyHashCheck: true,
    });
    expect(replay.status).toBe('replay_rejected');

    // When requireBodyHashCheck is false, different dedupKey with same bodyHash is accepted
    const allowedWithoutCheck = await store.ingestEvent({
      event: makeEvent({ id: 'evt-gh-2' }),
      dedupKey: 'conn:conn-gh-1:deliv-200',
      bodyHash: 'sha256:deadbeef',
      requireBodyHashCheck: false,
    });
    expect(allowedWithoutCheck.status).toBe('accepted');

    // Stored event starts with fanoutState: 'pending'
    const stored = await store.getEvent(accepted.eventId);
    expect(stored?.fanoutState).toBe('pending');
    expect(stored?.dedupKey).toBe('conn:conn-gh-1:deliv-100');
  });

  // case: S-447.1
  it('prevents two concurrent dispatchers from claiming the same pending delivery and converges idempotently on admission', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new EventInboxStore({ docs });

    const ingest = await store.ingestEvent({
      event: makeEvent(),
      dedupKey: 'src:conn:conn-gh-1:evt-race-1',
    });
    expect(ingest.status).toBe('accepted');
    if (ingest.status === 'replay_rejected' || ingest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }

    const fanout = await store.fanoutEvent(ingest.eventId, [makeSubscription()]);
    expect(fanout.created).toHaveLength(1);
    const deliveryId = fanout.created[0]!.deliveryId;

    // Race two concurrent workers on the exact same delivery
    const [claimA, claimB] = await Promise.all([
      store.claimDelivery({ deliveryId, workerId: 'worker-a', leaseMs: 30_000 }),
      store.claimDelivery({ deliveryId, workerId: 'worker-b', leaseMs: 30_000 }),
    ]);

    const winners = [claimA, claimB].filter((c) => c !== null);
    expect(winners).toHaveLength(1);
    const winner = winners[0]!;
    expect(winner.attempts).toBe(1);
    expect(['worker-a', 'worker-b']).toContain(winner.leaseOwner);

    // Admission converges to single logical runId and is idempotent on retry recovery
    const admitted = await store.markAdmitted(deliveryId, 'run-123');
    expect(admitted.status).toBe('admitted');
    expect(admitted.runId).toBe('run-123');
    expect(admitted.leaseOwner).toBeUndefined();
    expect(admitted.leaseExpiresAt).toBeUndefined();

    const recovered = await store.markAdmitted(deliveryId, 'run-123');
    expect(recovered.status).toBe('admitted');
    expect(recovered.runId).toBe('run-123');

    await expect(store.markAdmitted(deliveryId, 'run-different')).rejects.toThrow();
  });

  // case: S-447.2
  it('never fails durable ingestion when IEventBus wake-up hint fails and recovers via sweep', async () => {
    const docs = createInMemoryDocumentDatabase();
    const failingBus: IEventBus = {
      publish: vi.fn().mockRejectedValue(new Error('event bus unavailable')),
      subscribe: vi.fn().mockReturnValue(() => undefined),
    };
    const workingBus = new InMemoryEventBus();
    const hints: Array<{ eventId: string }> = [];
    workingBus.subscribe<{ eventId: string }>(EVENTS_INGESTED_TOPIC, async (payload) => {
      hints.push(payload);
    });

    // First verify healthy bus receives wake-up hint
    const storeWithHealthyBus = new EventInboxStore({ docs, eventBus: workingBus });
    const first = await storeWithHealthyBus.ingestEvent({
      event: makeEvent({ id: 'evt-hint-ok' }),
      dedupKey: 'src:conn:conn-gh-1:evt-hint-ok',
    });
    expect(first.status).toBe('accepted');
    if (first.status === 'replay_rejected' || first.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    expect(hints).toEqual([{ eventId: first.eventId }]);

    // Now verify failing bus never fails ingestion
    const storeWithDroppedHint = new EventInboxStore({ docs, eventBus: failingBus });
    const second = await storeWithDroppedHint.ingestEvent({
      event: makeEvent({ id: 'evt-hint-dropped' }),
      dedupKey: 'src:conn:conn-gh-1:evt-hint-dropped',
    });
    expect(second.status).toBe('accepted');
    if (second.status === 'replay_rejected' || second.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    expect(failingBus.publish).toHaveBeenCalledWith(EVENTS_INGESTED_TOPIC, {
      eventId: second.eventId,
    });

    // Sweep reconciles pending events and claims due deliveries despite dropped hints
    const sub = makeSubscription();
    const swept = await storeWithDroppedHint.sweep({
      workerId: 'sweeper-1',
      leaseMs: 30_000,
      resolveSubscriptions: () => [sub],
    });

    expect(swept.reconciledEventIds).toContain(second.eventId);
    const deliveries = await storeWithDroppedHint.listDeliveries({ eventId: second.eventId });
    expect(deliveries).toHaveLength(1);
    expect(swept.claimedDeliveries.some((d) => d.deliveryId === deliveries[0]!.deliveryId)).toBe(true);
  });

  // case: S-447.3
  it('transitions failing delivery through retry backoff to dead_letter with retentionUntil and expires overdue deliveries', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new EventInboxStore({
      docs,
      now: () => now,
      defaultBaseBackoffMs: 1_000,
      defaultMaxBackoffMs: 10_000,
      defaultRetentionMs: 7 * 24 * 60 * 60 * 1000,
    });

    const ingest = await store.ingestEvent({
      event: makeEvent({ id: 'evt-backoff-1' }),
      dedupKey: 'src:conn:conn-gh-1:evt-backoff-1',
    });
    expect(ingest.status).not.toBe('replay_rejected');
    if (ingest.status === 'replay_rejected' || ingest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }

    const failingSub = makeSubscription({
      subscriptionId: 'sub-failing',
      maxAttempts: 3,
      ttlMs: 60_000,
    });
    const expiringSub = makeSubscription({
      subscriptionId: 'sub-expiring',
      maxAttempts: 3,
      ttlMs: 5_000,
    });

    const fanout = await store.fanoutEvent(ingest.eventId, [failingSub, expiringSub], { now });
    const failingDelivery = fanout.created.find((d) => d.subscriptionId === 'sub-failing')!;
    const expiringDelivery = fanout.created.find((d) => d.subscriptionId === 'sub-expiring')!;

    // Attempt 1 -> retry with 1s backoff
    const claim1 = await store.claimDelivery({
      deliveryId: failingDelivery.deliveryId,
      workerId: 'w-1',
      leaseMs: 10_000,
      now,
    });
    expect(claim1?.attempts).toBe(1);
    const fail1 = await store.markFailed(failingDelivery.deliveryId, {
      error: 'downstream unavailable',
      now,
    });
    expect(fail1.status).toBe('retry');
    expect(fail1.nextAttemptAt).toBe(now + 1_000);
    expect(fail1.lastError).toBe('downstream unavailable');

    // Cannot claim before backoff timestamp
    expect(
      await store.claimDelivery({
        deliveryId: failingDelivery.deliveryId,
        workerId: 'w-1',
        leaseMs: 10_000,
        now: now + 500,
      }),
    ).toBeNull();

    // Advance past backoff -> Attempt 2 -> retry with 2s backoff
    now += 1_000;
    const claim2 = await store.claimDelivery({
      deliveryId: failingDelivery.deliveryId,
      workerId: 'w-1',
      leaseMs: 10_000,
      now,
    });
    expect(claim2?.attempts).toBe(2);
    const fail2 = await store.markFailed(failingDelivery.deliveryId, {
      error: 'downstream timeout',
      now,
    });
    expect(fail2.status).toBe('retry');
    expect(fail2.nextAttemptAt).toBe(now + 2_000);

    // Advance past Attempt 2 backoff AND past expiringSub ttlMs (5s total from t0)
    now += 4_500;
    const swept = await store.sweep({
      workerId: 'sweeper',
      leaseMs: 10_000,
      resolveSubscriptions: () => [],
      now,
    });
    expect(swept.expiredDeliveryIds).toEqual([expiringDelivery.deliveryId]);
    const expiredList = await store.listDeliveries({ status: 'expired' });
    expect(expiredList).toHaveLength(1);
    expect(expiredList[0]!.deliveryId).toBe(expiringDelivery.deliveryId);
    expect(expiredList[0]!.reason).toBe('ttl_expired');

    // Failing delivery was claimed as Attempt 3 by sweep -> markFailed reaches dead_letter
    const claimedFailing = swept.claimedDeliveries.find(
      (d) => d.deliveryId === failingDelivery.deliveryId,
    );
    expect(claimedFailing?.attempts).toBe(3);
    const fail3 = await store.markFailed(failingDelivery.deliveryId, {
      error: 'downstream permanently failing',
      now,
    });
    expect(fail3.status).toBe('dead_letter');
    expect(fail3.reason).toBe('max_attempts_exceeded');
    expect(fail3.retentionUntil).toBe(now + 7 * 24 * 60 * 60 * 1000);
  });

  // case: S-447.4
  it('replays only terminal deliveries (dead_letter/expired/rejected) with audit linkage without touching admitted siblings', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new EventInboxStore({ docs, now: () => now });

    const ingest = await store.ingestEvent({
      event: makeEvent({ id: 'evt-replay-1' }),
      dedupKey: 'src:conn:conn-gh-1:evt-replay-1',
    });
    expect(ingest.status).not.toBe('replay_rejected');
    if (ingest.status === 'replay_rejected' || ingest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }

    const subAdmitted = makeSubscription({ subscriptionId: 'sub-ok', projectId: 'proj-ok' });
    const subDead = makeSubscription({ subscriptionId: 'sub-dead', projectId: 'proj-dead', maxAttempts: 1 });
    const subRejected = makeSubscription({ subscriptionId: 'sub-rej', projectId: 'proj-rej' });

    const fanout = await store.fanoutEvent(ingest.eventId, [subAdmitted, subDead, subRejected], { now });
    const okDelivery = fanout.created.find((d) => d.subscriptionId === 'sub-ok')!;
    const deadDelivery = fanout.created.find((d) => d.subscriptionId === 'sub-dead')!;
    const rejectedDelivery = fanout.created.find((d) => d.subscriptionId === 'sub-rej')!;

    await store.markAdmitted(okDelivery.deliveryId, 'run-sibling-ok', now);
    await store.markFailed(deadDelivery.deliveryId, { error: 'boom', retryable: false, now });
    await store.markRejected(rejectedDelivery.deliveryId, 'grant_revoked', now);

    // Cannot replay admitted delivery
    await expect(store.replayDelivery(okDelivery.deliveryId, 'operator-1', now)).rejects.toThrow();

    // Replay dead_letter creates a new traceable pending row
    now += 5_000;
    const replayDead = await store.replayDelivery(deadDelivery.deliveryId, 'operator-1', now);
    expect(replayDead.deliveryId).not.toBe(deadDelivery.deliveryId);
    expect(replayDead.status).toBe('pending');
    expect(replayDead.attempts).toBe(0);
    expect(replayDead.replayedFromDeliveryId).toBe(deadDelivery.deliveryId);
    expect(replayDead.replayedBy).toBe('operator-1');
    expect(replayDead.subscriptionId).toBe('sub-dead');

    // Rejected delivery is also replayable
    const replayRej = await store.replayDelivery(rejectedDelivery.deliveryId, 'operator-2', now);
    expect(replayRej.status).toBe('pending');
    expect(replayRej.replayedFromDeliveryId).toBe(rejectedDelivery.deliveryId);
    expect(replayRej.replayedBy).toBe('operator-2');

    // Admitted sibling remains untouched with zero duplicates
    const okDeliveries = await store.listDeliveries({
      eventId: ingest.eventId,
      subscriptionId: 'sub-ok',
    });
    expect(okDeliveries).toHaveLength(1);
    expect(okDeliveries[0]!.status).toBe('admitted');
    expect(okDeliveries[0]!.runId).toBe('run-sibling-ok');
  });

  // case: S-447.5
  it('reconciles fanout_pending events idempotently after crashes before first delivery and midway between subscriptions', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new EventInboxStore({ docs });

    const subA = makeSubscription({ subscriptionId: 'sub-a', projectId: 'proj-a' });
    const subB = makeSubscription({ subscriptionId: 'sub-b', projectId: 'proj-b' });

    // (a) Crash before first Delivery row is written (event remains fanoutState: 'pending')
    const ingestA = await store.ingestEvent({
      event: makeEvent({ id: 'evt-crash-before' }),
      dedupKey: 'src:conn:conn-gh-1:evt-crash-before',
    });
    expect(ingestA.status).not.toBe('replay_rejected');
    if (ingestA.status === 'replay_rejected' || ingestA.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    expect((await store.getEvent(ingestA.eventId))?.fanoutState).toBe('pending');
    expect(await store.listDeliveries({ eventId: ingestA.eventId })).toHaveLength(0);

    // (b) Crash midway after creating first subscription's Delivery row
    const ingestB = await store.ingestEvent({
      event: makeEvent({ id: 'evt-crash-midway' }),
      dedupKey: 'src:conn:conn-gh-1:evt-crash-midway',
    });
    expect(ingestB.status).not.toBe('replay_rejected');
    if (ingestB.status === 'replay_rejected' || ingestB.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    await expect(
      store.fanoutEvent(ingestB.eventId, [subA, subB], {
        onAfterDeliveryCreated: (index) => {
          if (index === 0) {
            throw new Error('simulated crash midway through fanout');
          }
        },
      }),
    ).rejects.toThrow('simulated crash midway through fanout');

    expect((await store.getEvent(ingestB.eventId))?.fanoutState).toBe('pending');
    const partial = await store.listDeliveries({ eventId: ingestB.eventId });
    expect(partial).toHaveLength(1);
    expect(partial[0]!.subscriptionId).toBe('sub-a');

    // Run sweep recovery -> reconciles both events idempotently
    const swept = await store.sweep({
      workerId: 'sweeper-rec',
      leaseMs: 30_000,
      resolveSubscriptions: () => [subA, subB],
    });

    expect(swept.reconciledEventIds).toContain(ingestA.eventId);
    expect(swept.reconciledEventIds).toContain(ingestB.eventId);

    for (const eventId of [ingestA.eventId, ingestB.eventId]) {
      const eventRecord = await store.getEvent(eventId);
      expect(eventRecord?.fanoutState).toBe('complete');

      const deliveries = await store.listDeliveries({ eventId });
      expect(deliveries).toHaveLength(2);
      const subIds = deliveries.map((d) => d.subscriptionId).sort();
      expect(subIds).toEqual(['sub-a', 'sub-b']);
    }

    // Re-running fanoutEvent again creates zero duplicates
    const secondFanout = await store.fanoutEvent(ingestB.eventId, [subA, subB]);
    expect(secondFanout.created).toHaveLength(0);
    expect(secondFanout.existing).toHaveLength(2);
  });

  // case: S-440.2
  it('rejects events outside replayWindowSec and checks bodyHash on concurrent duplicate-key race', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new EventInboxStore({ docs, now: () => now });

    // Stale timestamp outside 300s replay window is rejected before persisting
    const stale = await store.ingestEvent({
      event: makeEvent({ id: 'evt-stale-ts' }),
      dedupKey: 'conn:conn-gh-1:deliv-stale',
      bodyHash: 'sha256:stale',
      eventTimestampMs: now - 301_000,
      replayWindowSec: 300,
    });
    expect(stale).toEqual({ status: 'replay_rejected', reason: 'timestamp_outside_window' });
    expect(await store.listDeliveries()).toHaveLength(0);

    // Future timestamp outside replay window is also rejected
    const future = await store.ingestEvent({
      event: makeEvent({ id: 'evt-future-ts' }),
      dedupKey: 'conn:conn-gh-1:deliv-future',
      bodyHash: 'sha256:future',
      eventTimestampMs: now + 301_000,
      replayWindowSec: 300,
    });
    expect(future).toEqual({ status: 'replay_rejected', reason: 'timestamp_outside_window' });

    // Timestamp inside replay window succeeds
    const valid = await store.ingestEvent({
      event: makeEvent({ id: 'evt-fresh-ts' }),
      dedupKey: 'conn:conn-gh-1:deliv-fresh',
      bodyHash: 'sha256:original',
      eventTimestampMs: now - 60_000,
      replayWindowSec: 300,
    });
    expect(valid.status).toBe('accepted');

    // Simulate concurrent unique-index race where findEventDocByDedupKey initially misses,
    // another writer commits same dedupKey with a different bodyHash, and insertOne throws E11000.
    const originalFind = docs.find.bind(docs);
    const originalInsert = docs.insertOne.bind(docs);
    let racedOnce = false;
    const findSpy = vi.spyOn(docs, 'find').mockImplementation(async (...args) => {
      const [collection, filter] = args;
      if (
        !racedOnce &&
        collection === 'event_inbox' &&
        filter &&
        typeof filter === 'object' &&
        'dedupKey' in filter
      ) {
        racedOnce = true;
        return [];
      }
      return originalFind(...args);
    });
    const insertSpy = vi.spyOn(docs, 'insertOne').mockRejectedValueOnce(new Error('duplicate key'));

    const raced = await store.ingestEvent({
      event: makeEvent({ id: 'evt-tampered-race' }),
      dedupKey: 'conn:conn-gh-1:deliv-fresh',
      bodyHash: 'sha256:tampered',
      requireBodyHashCheck: true,
    });
    expect(raced.status).toBe('replay_rejected');
    if (raced.status === 'replay_rejected' || raced.status === 'conflict') {
      expect(raced.reason).toBe('body_hash_mismatch');
    }
    findSpy.mockRestore();
    insertSpy.mockImplementation(originalInsert);
  });

  // case: S-447.1
  it('fences markAdmitted, markSuppressed, and markFailed by leaseOwner so expired workers cannot overwrite another worker', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new EventInboxStore({ docs, now: () => now });

    const ingest = await store.ingestEvent({
      event: makeEvent({ id: 'evt-fence-1' }),
      dedupKey: 'src:conn:conn-gh-1:evt-fence-1',
    });
    if (ingest.status === 'replay_rejected' || ingest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    const fanout = await store.fanoutEvent(ingest.eventId, [makeSubscription()], { now });
    const deliveryId = fanout.created[0]!.deliveryId;

    // Worker A claims with 10s lease
    const claimA = await store.claimDelivery({ deliveryId, workerId: 'worker-a', leaseMs: 10_000, now });
    expect(claimA?.leaseOwner).toBe('worker-a');

    // Lease expires and Worker B reclaims
    now += 11_000;
    const claimB = await store.claimDelivery({ deliveryId, workerId: 'worker-b', leaseMs: 10_000, now });
    expect(claimB?.leaseOwner).toBe('worker-b');

    // Stale Worker A cannot settle the delivery via any fenced method
    await expect(store.markAdmitted(deliveryId, 'run-stale', now, 'worker-a')).rejects.toThrow(/lease/i);
    await expect(store.markSuppressed(deliveryId, 'paused', now, 'worker-a')).rejects.toThrow(/lease/i);
    await expect(
      store.markFailed(deliveryId, { error: 'late failure', now, leaseOwner: 'worker-a' }),
    ).rejects.toThrow(/lease/i);

    // Current lease holder Worker B succeeds cleanly
    const admitted = await store.markAdmitted(deliveryId, 'run-winner', now, 'worker-b');
    expect(admitted.status).toBe('admitted');
    expect(admitted.runId).toBe('run-winner');
  });

  // case: S-440.2
  it('enforces cross-instance bodyHash replay protection atomically via unique bodyHashKey without colliding unhashed events', async () => {
    const docs = createInMemoryDocumentDatabase();
    const storeA = new EventInboxStore({ docs });
    const storeB = new EventInboxStore({ docs });

    // Unhashed events and requireBodyHashCheck: false events must never collide on bodyHashKey
    const unhashed1 = await storeA.ingestEvent({
      event: makeEvent({ id: 'evt-unhashed-1' }),
      dedupKey: 'conn:conn-gh-1:unhashed-1',
    });
    const unhashed2 = await storeB.ingestEvent({
      event: makeEvent({ id: 'evt-unhashed-2' }),
      dedupKey: 'conn:conn-gh-1:unhashed-2',
    });
    const unchecked1 = await storeA.ingestEvent({
      event: makeEvent({ id: 'evt-unchecked-1' }),
      dedupKey: 'conn:conn-gh-1:unchecked-1',
      bodyHash: 'sha256:shared-unchecked',
      requireBodyHashCheck: false,
    });
    const unchecked2 = await storeB.ingestEvent({
      event: makeEvent({ id: 'evt-unchecked-2' }),
      dedupKey: 'conn:conn-gh-1:unchecked-2',
      bodyHash: 'sha256:shared-unchecked',
      requireBodyHashCheck: false,
    });
    expect(unhashed1.status).toBe('accepted');
    expect(unhashed2.status).toBe('accepted');
    expect(unchecked1.status).toBe('accepted');
    expect(unchecked2.status).toBe('accepted');

    // Simulate two separate instances passing their pre-insert read checks simultaneously
    // before either writes into the shared IDocumentDatabase.
    const originalFind = docs.find.bind(docs);
    let preChecksSeen = 0;
    let releaseBarrier!: () => void;
    const bothPassedPreCheck = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const findSpy = vi.spyOn(docs, 'find').mockImplementation(async (...args) => {
      const [collection, filter] = args;
      if (
        collection === 'event_inbox' &&
        filter &&
        typeof filter === 'object' &&
        'source' in filter &&
        'bodyHash' in filter &&
        preChecksSeen < 2
      ) {
        preChecksSeen += 1;
        if (preChecksSeen === 2) {
          releaseBarrier();
        } else {
          await bothPassedPreCheck;
        }
        return [];
      }
      return originalFind(...args);
    });

    try {
      const [resA, resB] = await Promise.all([
        storeA.ingestEvent({
          event: makeEvent({ id: 'evt-race-body-a' }),
          dedupKey: 'conn:conn-gh-1:race-body-a',
          bodyHash: 'sha256:race-payload',
          requireBodyHashCheck: true,
        }),
        storeB.ingestEvent({
          event: makeEvent({ id: 'evt-race-body-b' }),
          dedupKey: 'conn:conn-gh-1:race-body-b',
          bodyHash: 'sha256:race-payload',
          requireBodyHashCheck: true,
        }),
      ]);

      const accepted = [resA, resB].filter((r) => r.status === 'accepted');
      const rejected = [resA, resB].filter((r) => r.status === 'replay_rejected');
      expect(accepted).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toEqual({
        status: 'replay_rejected',
        existingEventId: accepted[0]!.eventId,
        reason: 'body_hash_replay_detected',
      });
    } finally {
      findSpy.mockRestore();
    }
  });

  // case: S-447.5
  it('queries recent events by eventType, optional tenant/project, sinceMs, and correlationId/data.correlationKey/subject', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new EventInboxStore({ docs, now: () => now });

    // Too old (before sinceMs)
    const oldIngest = await store.ingestEvent({
      event: makeEvent({
        id: 'evt-old',
        type: 'ci.finished',
        tenantId: 't1',
        projectId: 'p1',
        correlationId: 'corr-1',
      }),
      dedupKey: 'q:old',
    });
    expect(oldIngest.status).toBe('accepted');

    now += 10_000;
    const byCorrId = await store.ingestEvent({
      event: makeEvent({
        id: 'evt-corr-id',
        type: 'ci.finished',
        tenantId: 't1',
        projectId: 'p1',
        correlationId: 'corr-1',
        data: { status: 'green' },
      }),
      dedupKey: 'q:corr-id',
    });
    now += 1_000;
    const byDataKey = await store.ingestEvent({
      event: makeEvent({
        id: 'evt-data-key',
        type: 'ci.finished',
        tenantId: 't1',
        projectId: 'p1',
        data: { correlationKey: 'corr-1', step: 'build' },
      }),
      dedupKey: 'q:data-key',
    });
    now += 1_000;
    const bySubject = await store.ingestEvent({
      event: makeEvent({
        id: 'evt-subject',
        type: 'ci.finished',
        tenantId: 't1',
        projectId: 'p1',
        subject: 'corr-1',
        data: { ok: true },
      }),
      dedupKey: 'q:subject',
    });
    // Non-matching project, tenant, eventType
    await store.ingestEvent({
      event: makeEvent({
        id: 'evt-other-proj',
        type: 'ci.finished',
        tenantId: 't1',
        projectId: 'p2',
        correlationId: 'corr-1',
      }),
      dedupKey: 'q:other-proj',
    });
    await store.ingestEvent({
      event: makeEvent({
        id: 'evt-other-tenant',
        type: 'ci.finished',
        tenantId: 't2',
        projectId: 'p1',
        correlationId: 'corr-1',
      }),
      dedupKey: 'q:other-tenant',
    });
    await store.ingestEvent({
      event: makeEvent({
        id: 'evt-other-type',
        type: 'ci.started',
        tenantId: 't1',
        projectId: 'p1',
        correlationId: 'corr-1',
      }),
      dedupKey: 'q:other-type',
    });

    if (
      byCorrId.status !== 'accepted' ||
      byDataKey.status !== 'accepted' ||
      bySubject.status !== 'accepted'
    ) {
      throw new Error('Expected accepted events');
    }

    const found = await store.findRecentEvents({
      tenantId: 't1',
      projectId: 'p1',
      eventType: 'ci.finished',
      correlationKey: 'corr-1',
      sinceMs: 1_700_000_005_000,
    });
    expect(found.map((e) => e.eventId)).toEqual([
      bySubject.eventId,
      byDataKey.eventId,
      byCorrId.eventId,
    ]);
    expect(found[0]).toMatchObject({
      tenantId: 't1',
      projectId: 'p1',
      eventType: 'ci.finished',
      correlationKey: 'corr-1',
      payload: { ok: true },
    });

    const limited = await store.findRecentEvents({
      tenantId: 't1',
      projectId: 'p1',
      eventType: 'ci.finished',
      correlationKey: 'corr-1',
      sinceMs: 1_700_000_005_000,
      limit: 2,
    });
    expect(limited).toHaveLength(2);
    expect(limited.map((e) => e.eventId)).toEqual([bySubject.eventId, byDataKey.eventId]);
  });
});
