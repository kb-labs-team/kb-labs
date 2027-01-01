import { describe, expect, it, vi } from 'vitest';
import {
  PLATFORM_AUDIT_COLLECTION,
  PlatformAuditStore,
  QUOTA_COLLECTIONS,
  type INotifier,
  type NotificationEvent,
  type QuotaAlertOutboxRecord,
} from '@kb-labs/core-platform';
import { InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import {
  QuotaAlertOutboxWorker,
  parseQuotaScopeKey,
  resolveActivityRoute,
  type QuotaActivityItem,
} from '../alert-outbox-worker.js';

interface StoredAuditDoc extends BaseDocument {
  fields: {
    event: string;
    actorId: string;
    targetId: string;
    details?: Record<string, string>;
  };
}

const BASE_NOW_MS = Date.UTC(2027, 0, 15, 12, 0, 0);

function makeAlert(overrides: Partial<QuotaAlertOutboxRecord> = {}): Omit<QuotaAlertOutboxRecord, keyof BaseDocument> {
  const alertId = overrides.alertId ?? 'alert-1';
  return {
    alertId,
    eventName: 'quota.threshold_crossed',
    severity: 'warning',
    installationId: 'inst-1',
    tenantId: 'ten-1',
    projectId: 'prj-a',
    scopeKey: 'inst:inst-1|ten:ten-1|prj:prj-a|kind:project|id:prj-a',
    resource: 'llm',
    metric: 'ai.cost_nano_usd',
    windowBucketKey: '2027-01-15',
    resetGeneration: 0,
    thresholdPct: 80,
    alertGeneration: 1,
    summary: 'Project spend reached 80%',
    channels: {
      audit: { alertDeliveryId: `${alertId}:audit`, status: 'pending', attempts: 0 },
      activity: { alertDeliveryId: `${alertId}:activity`, status: 'pending', attempts: 0 },
      studio: { alertDeliveryId: `${alertId}:studio`, status: 'pending', attempts: 0 },
      notifier: { alertDeliveryId: `${alertId}:notifier`, status: 'pending', attempts: 0 },
    },
    occurredAtMs: BASE_NOW_MS,
    ...overrides,
  };
}

describe('parseQuotaScopeKey & resolveActivityRoute', () => {
  it('parses canonical scope keys and handles malformed or unknown segments', () => {
    expect(parseQuotaScopeKey('inst:inst-1|ten:ten-1|prj:prj-a|kind:user|id:usr-42')).toEqual({
      installationId: 'inst-1',
      tenantId: 'ten-1',
      projectId: 'prj-a',
      scopeType: 'user',
      scopeId: 'usr-42',
    });

    expect(parseQuotaScopeKey('badsegment|kind:mystery|:empty|id:x')).toEqual({
      installationId: '',
      tenantId: '',
      projectId: '',
      scopeType: 'unknown',
      scopeId: 'x',
    });
  });

  it('routes user, project, app, and org scopes to their ADR-0056 audiences', () => {
    const userConcrete = resolveActivityRoute(
      makeAlert({
        projectId: 'prj-a',
        scopeKey: 'inst:i|ten:t|prj:prj-a|kind:user|id:usr-1',
      }) as QuotaAlertOutboxRecord,
    );
    expect(userConcrete).toMatchObject({
      audience: 'user-session',
      targetUserId: 'usr-1',
      link: '/account/quotas?projectId=prj-a',
      scopeType: 'user',
      scopeId: 'usr-1',
    });

    const userOrg = resolveActivityRoute(
      makeAlert({
        projectId: '_org',
        scopeKey: 'inst:i|ten:t|prj:_org|kind:user|id:usr-1',
      }) as QuotaAlertOutboxRecord,
    );
    expect(userOrg.link).toBe('/account/quotas');

    for (const kind of ['project', 'user_default', 'automation'] as const) {
      const route = resolveActivityRoute(
        makeAlert({
          projectId: 'prj-b',
          scopeKey: `inst:i|ten:t|prj:prj-b|kind:${kind}|id:ent-1`,
        }) as QuotaAlertOutboxRecord,
      );
      expect(route).toMatchObject({
        audience: 'project-admin',
        link: '/projects/prj-b/access?tab=quotas',
        scopeType: kind,
      });
    }

    const projectApp = resolveActivityRoute(
      makeAlert({
        projectId: 'prj-c',
        scopeKey: 'inst:i|ten:t|prj:prj-c|kind:app|id:app-1',
      }) as QuotaAlertOutboxRecord,
    );
    expect(projectApp).toMatchObject({
      audience: 'project-admin',
      link: '/projects/prj-c/access?tab=quotas',
    });

    const platformApp = resolveActivityRoute(
      makeAlert({
        projectId: '_platform',
        scopeKey: 'inst:i|ten:t|prj:_platform|kind:app|id:app-2',
      }) as QuotaAlertOutboxRecord,
    );
    expect(platformApp).toMatchObject({
      audience: 'org-admin',
      link: '/admin/platform/apps',
    });

    const tenantRoute = resolveActivityRoute(
      makeAlert({
        projectId: '_org',
        scopeKey: 'inst:i|ten:t|prj:_org|kind:tenant|id:t',
      }) as QuotaAlertOutboxRecord,
    );
    expect(tenantRoute).toMatchObject({
      audience: 'org-admin',
      link: '/admin/platform/quotas',
    });
  });
});

describe('QuotaAlertOutboxWorker', () => {
  it('dispatches pending alerts across audit, activity, studio, and notifier and deduplicates replays', async () => {
    const docs = new InMemoryDocumentDatabase();
    const authAudit = new PlatformAuditStore(docs, () => BASE_NOW_MS);
    const activityItems: QuotaActivityItem[] = [];
    const studioItems: QuotaActivityItem[] = [];
    const notified: Array<Omit<NotificationEvent, 'id' | 'emittedAt'>> = [];

    const notifier: INotifier = {
      notify: vi.fn(async (event) => {
        notified.push(event);
      }),
      subscribe: vi.fn(() => () => {}),
    };

    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({ alertId: 'alert-all', severity: 'critical' }),
    );

    const worker = new QuotaAlertOutboxWorker({
      docs,
      authAudit,
      activitySink: {
        deliver: vi.fn(async (item) => {
          activityItems.push(item);
          return { status: 'delivered' as const };
        }),
      },
      studioSink: {
        deliver: vi.fn(async (item) => {
          studioItems.push(item);
          return { status: 'delivered' as const };
        }),
      },
      notifier,
      hasConfiguredNotifierChannel: true,
      logger: new NoOpLogger(),
      now: () => BASE_NOW_MS + 1000,
    });

    const first = await worker.dispatchPending();
    expect(first).toEqual({
      processedAlerts: 1,
      delivered: 4,
      skippedNoChannel: 0,
      awaitingAck: 0,
      failed: 0,
      alreadyAcked: 0,
    });

    const auditDocs = await docs.find<StoredAuditDoc>(PLATFORM_AUDIT_COLLECTION, {});
    expect(auditDocs).toHaveLength(1);
    expect(auditDocs[0]?.fields.event).toBe('quota.threshold_crossed');
    expect(auditDocs[0]?.fields.actorId).toBe('system:quota-alert-worker');
    expect(auditDocs[0]?.fields.details).toMatchObject({
      alertId: 'alert-all',
      alertDeliveryId: 'alert-all:audit',
      severity: 'critical',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      thresholdPct: '80',
    });

    expect(activityItems).toHaveLength(1);
    expect(activityItems[0]).toMatchObject({
      alertDeliveryId: 'alert-all:activity',
      audience: 'project-admin',
      link: '/projects/prj-a/access?tab=quotas',
    });
    expect(studioItems).toHaveLength(1);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({
      severity: 'critical',
      code: 'quota.threshold_crossed',
      audience: 'plugins-only',
      action: { url: '/projects/prj-a/access?tab=quotas', label: 'Open quotas' },
      metadata: {
        fundingClass: 'platform_system',
        alertId: 'alert-all',
        alertDeliveryId: 'alert-all:notifier',
      },
    });

    const stored = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-all' });
    expect(stored[0]?.channels.audit?.status).toBe('delivered');
    expect(stored[0]?.channels.audit?.deliveredAtMs).toBe(BASE_NOW_MS + 1000);
    expect(stored[0]?.channels.audit?.attempts).toBe(1);

    // Second pass deduplicates every already-delivered channel.
    const second = await worker.dispatchPending();
    expect(second).toEqual({
      processedAlerts: 0,
      delivered: 0,
      skippedNoChannel: 0,
      awaitingAck: 0,
      failed: 0,
      alreadyAcked: 4,
    });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it('keeps personal user quota alerts out of ops notifier while still delivering activity', async () => {
    const docs = new InMemoryDocumentDatabase();
    const activityItems: QuotaActivityItem[] = [];
    const notifier: INotifier = { notify: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };

    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-user',
        severity: 'info',
        scopeKey: 'inst:inst-1|ten:ten-1|prj:prj-a|kind:user|id:usr-9',
        channels: {
          activity: { alertDeliveryId: 'alert-user:activity', status: 'pending', attempts: 0 },
          notifier: { alertDeliveryId: 'alert-user:notifier', status: 'pending', attempts: 0 },
        },
      }),
    );

    const worker = new QuotaAlertOutboxWorker({
      docs,
      activitySink: {
        deliver: async (item) => {
          activityItems.push(item);
          return { status: 'delivered' };
        },
      },
      notifier,
      hasConfiguredNotifierChannel: true,
      logger: new NoOpLogger(),
    });

    const res = await worker.dispatchPending();
    expect(res).toMatchObject({ processedAlerts: 1, delivered: 1, skippedNoChannel: 1, failed: 0 });
    expect(activityItems[0]).toMatchObject({
      audience: 'user-session',
      targetUserId: 'usr-9',
      link: '/account/quotas?projectId=prj-a',
    });
    expect(notifier.notify).not.toHaveBeenCalled();

    const stored = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-user' });
    expect(stored[0]?.channels.notifier).toMatchObject({
      status: 'skipped_no_channel',
      lastError: 'user_scope_personal_session_only',
    });
  });

  it('skips notifier when no channel is configured and honors dynamic channel availability and confirmNotifierDelivery', async () => {
    const docs = new InMemoryDocumentDatabase();
    const notifier: INotifier = { notify: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    let channelReady = false;

    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-unconfigured',
        channels: {
          notifier: { alertDeliveryId: 'alert-unconfigured:notifier', status: 'pending', attempts: 0 },
          unknown_ch: { alertDeliveryId: 'alert-unconfigured:unknown', status: 'pending', attempts: 0 },
        },
      }),
    );

    const defaultWorker = new QuotaAlertOutboxWorker({
      docs,
      notifier,
      hasConfiguredNotifierChannel: () => channelReady,
      logger: new NoOpLogger(),
    });

    const first = await defaultWorker.dispatchPending();
    expect(first).toMatchObject({ processedAlerts: 1, delivered: 0, skippedNoChannel: 2 });
    expect(notifier.notify).not.toHaveBeenCalled();

    // Now test awaiting_ack via confirmNotifierDelivery.
    channelReady = true;
    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-awaiting',
        channels: {
          notifier: { alertDeliveryId: 'alert-awaiting:notifier', status: 'pending', attempts: 0 },
        },
      }),
    );

    const awaitingWorker = new QuotaAlertOutboxWorker({
      docs,
      notifier,
      hasConfiguredNotifierChannel: () => channelReady,
      confirmNotifierDelivery: async () => ({ confirmed: false }),
      logger: new NoOpLogger(),
    });

    const pendingRes = await awaitingWorker.dispatchPending();
    expect(pendingRes).toMatchObject({ processedAlerts: 1, awaitingAck: 1, delivered: 0 });
    expect(notifier.notify).toHaveBeenCalledTimes(1);

    const beforeAck = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-awaiting' });
    expect(beforeAck[0]?.channels.notifier?.status).toBe('pending');

    // Explicit ack with wrong deliveryId is ignored; exact deliveryId succeeds once.
    expect(await awaitingWorker.ackChannelDelivery({
      alertId: 'alert-awaiting',
      channel: 'notifier',
      alertDeliveryId: 'wrong-id',
      status: 'delivered',
    })).toBe(false);

    expect(await awaitingWorker.ackChannelDelivery({
      alertId: 'alert-awaiting',
      channel: 'notifier',
      alertDeliveryId: 'alert-awaiting:notifier',
      status: 'delivered',
    })).toBe(true);

    // Re-acking an already delivered channel is a no-op.
    expect(await awaitingWorker.ackChannelDelivery({
      alertId: 'alert-awaiting',
      channel: 'notifier',
      alertDeliveryId: 'alert-awaiting:notifier',
      status: 'delivered',
    })).toBe(false);

    // Test skippedNoChannel from confirmNotifierDelivery.
    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-confirm-skip',
        channels: {
          notifier: { alertDeliveryId: 'alert-confirm-skip:notifier', status: 'pending', attempts: 0 },
        },
      }),
    );
    const skipWorker = new QuotaAlertOutboxWorker({
      docs,
      notifier,
      hasConfiguredNotifierChannel: true,
      confirmNotifierDelivery: async () => ({
        confirmed: false,
        skippedNoChannel: true,
        reason: 'telegram_disabled',
      }),
      logger: new NoOpLogger(),
    });
    const skipRes = await skipWorker.dispatchPending();
    expect(skipRes).toMatchObject({ skippedNoChannel: 1 });
    const skipStored = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-confirm-skip' });
    expect(skipStored[0]?.channels.notifier).toMatchObject({
      status: 'skipped_no_channel',
      lastError: 'telegram_disabled',
    });
  });

  it('retries failed deliveries up to maxAttempts, logs warnings, and respects tenant filter and includeMaxedFailed', async () => {
    const docs = new InMemoryDocumentDatabase();
    const logger = new NoOpLogger();
    const warnSpy = vi.spyOn(logger, 'warn');

    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-flaky',
        tenantId: 'ten-a',
        occurredAtMs: BASE_NOW_MS,
        channels: {
          activity: { alertDeliveryId: 'alert-flaky:activity', status: 'pending', attempts: 0 },
        },
      }),
    );
    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-other-tenant',
        tenantId: 'ten-b',
        occurredAtMs: BASE_NOW_MS + 100,
        channels: {
          activity: { alertDeliveryId: 'alert-other-tenant:activity', status: 'pending', attempts: 0 },
        },
      }),
    );

    let shouldFail = true;
    const worker = new QuotaAlertOutboxWorker({
      docs,
      maxAttempts: 2,
      logger,
      activitySink: {
        deliver: async () => {
          if (shouldFail) {
            throw new Error('sink offline');
          }
          return { status: 'delivered' };
        },
      },
    });

    // Attempt 1 on ten-a only -> fails, leaves ten-b untouched.
    const r1 = await worker.dispatchPending({ tenantId: 'ten-a' });
    expect(r1).toMatchObject({ processedAlerts: 1, failed: 1, delivered: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Attempt 2 on ten-a -> reaches maxAttempts (2).
    const r2 = await worker.dispatchPending({ tenantId: 'ten-a' });
    expect(r2).toMatchObject({ processedAlerts: 1, failed: 1, delivered: 0 });

    const failedDoc = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-flaky' });
    expect(failedDoc[0]?.channels.activity).toMatchObject({
      status: 'failed',
      attempts: 2,
      lastError: 'sink offline',
    });

    // Even when sink recovers, maxed-out alert is skipped by default.
    shouldFail = false;
    const r3 = await worker.dispatchPending({ tenantId: 'ten-a' });
    expect(r3).toEqual({
      processedAlerts: 0,
      delivered: 0,
      skippedNoChannel: 0,
      awaitingAck: 0,
      failed: 0,
      alreadyAcked: 0,
    });

    // Passing includeMaxedFailed retries and succeeds.
    const r4 = await worker.dispatchPending({ tenantId: 'ten-a', includeMaxedFailed: true });
    expect(r4).toMatchObject({ processedAlerts: 1, delivered: 1, failed: 0 });

    // Other tenant alert is still pending until dispatched without tenant filter.
    const tenB = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-other-tenant' });
    expect(tenB[0]?.channels.activity?.status).toBe('pending');
  });

  it('returns false from ackChannelDelivery when alert does not exist and skips unconfigured audit/activity/studio sinks', async () => {
    const docs = new InMemoryDocumentDatabase();
    const worker = new QuotaAlertOutboxWorker({ docs, logger: new NoOpLogger() });

    expect(await worker.ackChannelDelivery({
      alertId: 'missing',
      channel: 'audit',
      alertDeliveryId: 'missing:audit',
      status: 'delivered',
    })).toBe(false);

    await docs.insertOne<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      makeAlert({
        alertId: 'alert-no-sinks',
        channels: {
          audit: { alertDeliveryId: 'alert-no-sinks:audit', status: 'pending', attempts: 0 },
          activity: { alertDeliveryId: 'alert-no-sinks:activity', status: 'pending', attempts: 0 },
          studio: { alertDeliveryId: 'alert-no-sinks:studio', status: 'pending', attempts: 0 },
        },
      }),
    );

    const res = await worker.dispatchPending();
    expect(res).toMatchObject({ processedAlerts: 1, skippedNoChannel: 3, delivered: 0 });

    const stored = await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, { alertId: 'alert-no-sinks' });
    expect(stored[0]?.channels.audit?.lastError).toBe('audit_store_not_configured');
    expect(stored[0]?.channels.activity?.lastError).toBe('activity_sink_not_configured');
    expect(stored[0]?.channels.studio?.lastError).toBe('studio_sink_not_configured');
  });
});
