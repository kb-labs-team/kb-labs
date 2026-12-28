import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { PlatformEvent } from '@kb-labs/gateway-contracts';
import {
  EventInboxStore,
  SubscriptionStore,
  TriggerLoopGuard,
} from '../index.js';

function makeEvent(overrides: Partial<PlatformEvent> = {}): PlatformEvent {
  return {
    id: overrides.id ?? 'evt-lineage-1',
    type: overrides.type ?? 'release.rolled_back',
    source: overrides.source ?? 'plugin:@kb-labs/release',
    occurredAt: overrides.occurredAt ?? '2026-12-28T00:00:00.000Z',
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId ?? 'proj-1',
    ...(overrides.causationDepth !== undefined ? { causationDepth: overrides.causationDepth } : {}),
    ...(overrides.causationId !== undefined ? { causationId: overrides.causationId } : {}),
    ...(overrides.lineage !== undefined ? { lineage: overrides.lineage } : {}),
    data: overrides.data ?? { releaseId: 'rel-1' },
  };
}

describe('TriggerLoopGuard trusted EventLineage', () => {
  it('suppresses causation cycles using trusted lineage.subscriptionPath', async () => {
    const docs = createInMemoryDocumentDatabase();
    const guard = new TriggerLoopGuard({ docs });

    const res = await guard.checkAndRecord({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-a',
      event: makeEvent({
        lineage: {
          correlationId: 'corr-1',
          rootEventId: 'evt-root',
          parentEventId: 'evt-parent',
          causationDepth: 1,
          originatingSubscriptionId: 'sub-b',
          subscriptionPath: ['sub-a', 'sub-b'],
        },
      }),
    });

    expect(res).toEqual({ allowed: false, reason: 'causation_cycle' });
  });

  it('enforces max_causation_depth from trusted lineage even if legacy causationDepth is lower', async () => {
    const docs = createInMemoryDocumentDatabase();
    const guard = new TriggerLoopGuard({ docs });

    const res = await guard.checkAndRecord({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-c',
      maxCausationDepth: 3,
      event: makeEvent({
        causationDepth: 0,
        lineage: {
          correlationId: 'corr-1',
          rootEventId: 'evt-root',
          causationDepth: 3,
          subscriptionPath: ['sub-a', 'sub-b'],
        },
      }),
    });

    expect(res).toEqual({ allowed: false, reason: 'max_causation_depth' });
  });

  it('ignores spoofed data.__originSubscriptionId when trusted event.lineage is present', async () => {
    const docs = createInMemoryDocumentDatabase();
    const guard = new TriggerLoopGuard({ docs });

    const res = await guard.checkAndRecord({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-clean',
      maxCausationDepth: 3,
      event: makeEvent({
        data: { __originSubscriptionId: 'sub-clean', causationDepth: 0 },
        lineage: {
          correlationId: 'corr-clean',
          rootEventId: 'evt-root',
          causationDepth: 1,
          subscriptionPath: ['sub-other'],
        },
      }),
    });

    expect(res).toEqual({ allowed: true });
  });

  it('treats missing lineage conservatively on subscription-originated events without allowing payload depth reset', async () => {
    const docs = createInMemoryDocumentDatabase();
    const guard = new TriggerLoopGuard({ docs });

    const res = await guard.checkAndRecord({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-b',
      maxCausationDepth: 1,
      event: makeEvent({
        source: 'subscription:sub-a',
        data: { causationDepth: 0 },
      }),
    });

    expect(res).toEqual({ allowed: false, reason: 'causation_depth_exceeded' });
  });
});

describe('EventInboxStore payloadDigest & expiration', () => {
  it('returns duplicate with original eventId for matching payloadDigest and conflict on mismatch without overwriting', async () => {
    const docs = createInMemoryDocumentDatabase();
    const inbox = new EventInboxStore({ docs });

    const first = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-1', data: { releaseId: 'rel-1', status: 'ok' } }),
      dedupKey: 'plugin:t1:p1:@kb-labs/release:release.rolled_back:1:rk-1',
      payloadDigest: 'digest-aaa',
      requireBodyHashCheck: false,
    });
    expect(first.status).toBe('accepted');
    if (first.status !== 'accepted') {
      throw new Error('Expected accepted');
    }

    const dup = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-2', data: { releaseId: 'rel-1', status: 'ok' } }),
      dedupKey: 'plugin:t1:p1:@kb-labs/release:release.rolled_back:1:rk-1',
      payloadDigest: 'digest-aaa',
      requireBodyHashCheck: false,
    });
    expect(dup).toEqual({ status: 'duplicate', eventId: first.eventId });

    const conflict = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-3', data: { releaseId: 'rel-1', status: 'tampered' } }),
      dedupKey: 'plugin:t1:p1:@kb-labs/release:release.rolled_back:1:rk-1',
      payloadDigest: 'digest-bbb',
      requireBodyHashCheck: false,
    });
    expect(conflict).toEqual({
      status: 'conflict',
      existingEventId: first.eventId,
      reason: 'payload_digest_mismatch',
    });

    const stored = await inbox.getEvent(first.eventId);
    expect(stored?.event.data).toEqual({ releaseId: 'rel-1', status: 'ok' });
  });

  it('expires both pending and retry deliveries with source_unavailable reason', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const inbox = new EventInboxStore({ docs, now: () => now });
    const subs = new SubscriptionStore({ docs, now: () => now });

    const sub = await subs.create({
      subscriptionId: 'sub-rel',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      source: 'plugin:@kb-labs/release',
      event: 'release.rolled_back',
      workflowRef: 'workflows/notify.yml@master',
      grantId: 'grant-1',
      inputMap: { release: '{{data.releaseId}}', staticFlag: true },
      producerIdentity: 'plugin:@kb-labs/release',
      eventContract: {
        version: 1,
        schemaDigest: 'abc123',
        producerIdentity: 'plugin:@kb-labs/release',
      },
      sourceUnavailable: false,
      schemaReviewRequired: false,
      permissionsUpdated: false,
    });

    expect(sub.inputMap).toEqual({ release: '{{data.releaseId}}', staticFlag: true });
    expect(sub.eventContract).toEqual({
      version: 1,
      schemaDigest: 'abc123',
      producerIdentity: 'plugin:@kb-labs/release',
    });

    const e1 = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-p' }),
      dedupKey: 'dk-p',
      requireBodyHashCheck: false,
    });
    const e2 = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-r' }),
      dedupKey: 'dk-r',
      requireBodyHashCheck: false,
    });
    if (e1.status !== 'accepted' || e2.status !== 'accepted') {
      throw new Error('Expected accepted');
    }
    await inbox.fanoutEvent(e1.eventId, [sub], { now });
    await inbox.fanoutEvent(e2.eventId, [sub], { now });

    const [d2] = await inbox.listDeliveries({ eventId: e2.eventId });
    await inbox.markFailed(d2!.deliveryId, { error: 'transient', retryable: true, now });

    const expiredCount = await inbox.expirePendingDeliveriesForSubscription(
      'proj-1',
      'sub-rel',
      'source_unavailable',
      now + 1000,
    );
    expect(expiredCount).toBe(2);

    const all = await inbox.listDeliveries({ subscriptionId: 'sub-rel' });
    expect(all).toHaveLength(2);
    for (const dlv of all) {
      expect(dlv.status).toBe('expired');
      expect(dlv.reason).toBe('source_unavailable');
      expect(dlv.leaseOwner).toBeUndefined();
      expect(dlv.leaseExpiresAt).toBeUndefined();
    }
  });
});
