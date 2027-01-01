/**
 * @module @kb-labs/gateway-app/quotas/alert-outbox-worker
 *
 * Durable dispatcher for `quota_alert_outbox` records (ADR-0076 Rev 10 §7).
 * Delivers each channel independently with deterministic `alertDeliveryId`
 * ack persistence, ADR-0056 audience routing, and zero ops-channel spam for
 * personal `user` quota alerts.
 */

import {
  QUOTA_COLLECTIONS,
  type INotifier,
  type NotificationEvent,
  type PlatformAuditStore,
  type QuotaAlertChannelDelivery,
  type QuotaAlertChannelStatus,
  type QuotaAlertOutboxRecord,
  type QuotaScopeType,
} from '@kb-labs/core-platform';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { ILogger } from '@kb-labs/core-platform';

export type QuotaActivityAudience = 'org-admin' | 'project-admin' | 'user-session';

export interface QuotaActivityItem {
  readonly alertDeliveryId: string;
  readonly alertId: string;
  readonly eventName: QuotaAlertOutboxRecord['eventName'];
  readonly severity: QuotaAlertOutboxRecord['severity'];
  readonly audience: QuotaActivityAudience;
  readonly tenantId: string;
  readonly projectId: string;
  readonly scopeType: QuotaScopeType | 'unknown';
  readonly scopeId: string;
  readonly scopeKey: string;
  readonly targetUserId?: string;
  readonly link: string;
  readonly summary: string;
  readonly occurredAtMs: number;
}

export type QuotaChannelDeliveryOutcome =
  | { status: 'delivered' }
  | { status: 'skipped_no_channel'; reason?: string }
  | { status: 'awaiting_ack' };

export interface QuotaActivitySink {
  deliver(item: QuotaActivityItem): Promise<QuotaChannelDeliveryOutcome>;
}

export interface QuotaNotifierDeliveryResult {
  readonly confirmed: boolean;
  readonly skippedNoChannel?: boolean;
  readonly reason?: string;
}

export interface QuotaAlertOutboxWorkerOptions {
  readonly docs: IDocumentDatabase;
  readonly authAudit?: PlatformAuditStore;
  readonly activitySink?: QuotaActivitySink;
  readonly studioSink?: QuotaActivitySink;
  readonly notifier?: INotifier;
  /**
   * Explicitly indicates whether at least one external notifier channel (e.g.
   * Telegram/Slack/email) is configured and available. Defaults to `false` when
   * omitted so publishing to a bare event bus never falsely marks `delivered`.
   */
  readonly hasConfiguredNotifierChannel?: boolean | (() => boolean);
  /**
   * Optional confirmation hook invoked after `notifier.notify()` returns.
   * When omitted and `notifier` has configured channels, confirmed resolution
   * of `notifier.notify()` marks the channel `delivered`. Return
   * `{ confirmed: false }` to leave the channel `pending` until an explicit
   * `ackChannelDelivery()` arrives from the channel delivery receipt stream.
   */
  readonly confirmNotifierDelivery?: (
    event: Omit<NotificationEvent, 'id' | 'emittedAt'> & { source?: string },
    deliveryId: string,
    record: QuotaAlertOutboxRecord,
  ) => Promise<QuotaNotifierDeliveryResult>;
  readonly logger?: ILogger;
  readonly now?: () => number;
  readonly maxAttempts?: number;
  readonly batchSize?: number;
}

export interface DispatchOutboxResult {
  readonly processedAlerts: number;
  readonly delivered: number;
  readonly skippedNoChannel: number;
  readonly awaitingAck: number;
  readonly failed: number;
  readonly alreadyAcked: number;
}

export interface ParsedScopeKey {
  readonly installationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly scopeType: QuotaScopeType | 'unknown';
  readonly scopeId: string;
}

const KNOWN_SCOPE_TYPES: ReadonlySet<string> = new Set<QuotaScopeType>([
  'installation',
  'tenant',
  'project_default',
  'project',
  'user_default',
  'user',
  'automation',
  'app',
]);

export function parseQuotaScopeKey(scopeKey: string): ParsedScopeKey {
  const parts = new Map<string, string>();
  for (const segment of scopeKey.split('|')) {
    const colon = segment.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    parts.set(segment.slice(0, colon), segment.slice(colon + 1));
  }
  const rawKind = parts.get('kind') ?? 'unknown';
  const scopeType: QuotaScopeType | 'unknown' = KNOWN_SCOPE_TYPES.has(rawKind)
    ? (rawKind as QuotaScopeType)
    : 'unknown';
  return {
    installationId: parts.get('inst') ?? '',
    tenantId: parts.get('ten') ?? '',
    projectId: parts.get('prj') ?? '',
    scopeType,
    scopeId: parts.get('id') ?? '',
  };
}

export function resolveActivityRoute(record: QuotaAlertOutboxRecord): {
  audience: QuotaActivityAudience;
  link: string;
  targetUserId?: string;
  scopeType: QuotaScopeType | 'unknown';
  scopeId: string;
} {
  const parsed = parseQuotaScopeKey(record.scopeKey);
  const effectiveProjectId =
    parsed.projectId && parsed.projectId !== '_org' && parsed.projectId !== '_all'
      ? parsed.projectId
      : record.projectId;
  const isConcreteProject =
    Boolean(effectiveProjectId) &&
    effectiveProjectId !== '_org' &&
    effectiveProjectId !== '_all' &&
    effectiveProjectId !== '_platform';

  if (parsed.scopeType === 'user') {
    return {
      audience: 'user-session',
      targetUserId: parsed.scopeId || undefined,
      link: isConcreteProject
        ? `/account/quotas?projectId=${encodeURIComponent(effectiveProjectId)}`
        : '/account/quotas',
      scopeType: parsed.scopeType,
      scopeId: parsed.scopeId,
    };
  }

  if (
    parsed.scopeType === 'project' ||
    parsed.scopeType === 'user_default' ||
    parsed.scopeType === 'automation' ||
    (parsed.scopeType === 'app' && isConcreteProject)
  ) {
    return {
      audience: 'project-admin',
      link: `/projects/${encodeURIComponent(effectiveProjectId)}/access?tab=quotas`,
      scopeType: parsed.scopeType,
      scopeId: parsed.scopeId,
    };
  }

  if (parsed.scopeType === 'app' && !isConcreteProject) {
    return {
      audience: 'org-admin',
      link: '/admin/platform/apps',
      scopeType: parsed.scopeType,
      scopeId: parsed.scopeId,
    };
  }

  return {
    audience: 'org-admin',
    link: '/admin/platform/quotas',
    scopeType: parsed.scopeType,
    scopeId: parsed.scopeId,
  };
}

function mapSeverity(
  severity: QuotaAlertOutboxRecord['severity'],
): NotificationEvent['severity'] {
  if (severity === 'critical') {
    return 'critical';
  }
  if (severity === 'warning') {
    return 'warn';
  }
  return 'info';
}

export class QuotaAlertOutboxWorker {
  private readonly docs: IDocumentDatabase;
  private readonly authAudit?: PlatformAuditStore;
  private readonly activitySink?: QuotaActivitySink;
  private readonly studioSink?: QuotaActivitySink;
  private readonly notifier?: INotifier;
  private readonly hasConfiguredNotifierChannel: boolean | (() => boolean);
  private readonly confirmNotifierDelivery?: QuotaAlertOutboxWorkerOptions['confirmNotifierDelivery'];
  private readonly logger?: ILogger;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly batchSize: number;

  constructor(options: QuotaAlertOutboxWorkerOptions) {
    this.docs = options.docs;
    this.authAudit = options.authAudit;
    this.activitySink = options.activitySink;
    this.studioSink = options.studioSink;
    this.notifier = options.notifier;
    this.hasConfiguredNotifierChannel = options.hasConfiguredNotifierChannel ?? false;
    this.confirmNotifierDelivery = options.confirmNotifierDelivery;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.maxAttempts = options.maxAttempts ?? 5;
    this.batchSize = options.batchSize ?? 100;
  }

  private isNotifierChannelAvailable(): boolean {
    if (!this.notifier) {
      return false;
    }
    if (typeof this.hasConfiguredNotifierChannel === 'function') {
      return this.hasConfiguredNotifierChannel();
    }
    return this.hasConfiguredNotifierChannel;
  }

  /**
   * Idempotently persist a per-channel delivery acknowledgment inside a
   * transaction, keyed by exact `alertDeliveryId`.
   */
  async ackChannelDelivery(input: {
    alertId: string;
    channel: string;
    alertDeliveryId: string;
    status: QuotaAlertChannelStatus;
    lastError?: string;
    deliveredAtMs?: number;
  }): Promise<boolean> {
    const nowMs = input.deliveredAtMs ?? this.now();
    return this.docs.transaction(async (tx) => {
      const rows = await tx.find<QuotaAlertOutboxRecord>(
        QUOTA_COLLECTIONS.alertOutbox,
        { alertId: input.alertId },
      );
      const fresh = rows[0];
      if (!fresh) {
        return false;
      }
      const existing: QuotaAlertChannelDelivery = fresh.channels[input.channel] ?? {
        alertDeliveryId: input.alertDeliveryId,
        status: 'pending',
        attempts: 0,
      };
      if (existing.alertDeliveryId !== input.alertDeliveryId) {
        return false;
      }
      if (existing.status === 'delivered' || existing.status === 'skipped_no_channel') {
        return false;
      }

      const nextDelivery: QuotaAlertChannelDelivery = {
        alertDeliveryId: existing.alertDeliveryId,
        status: input.status,
        attempts: existing.attempts + 1,
        ...(input.status === 'delivered' ? { deliveredAtMs: nowMs } : {}),
        ...(input.status === 'failed' && input.lastError
          ? { lastError: input.lastError }
          : input.status === 'skipped_no_channel' && input.lastError
            ? { lastError: input.lastError }
            : {}),
      };

      await tx.updateById<QuotaAlertOutboxRecord>(
        QUOTA_COLLECTIONS.alertOutbox,
        fresh.id,
        {
          $set: {
            channels: {
              ...fresh.channels,
              [input.channel]: nextDelivery,
            },
          },
        },
      );
      return true;
    });
  }

  /**
   * Scan `quota_alert_outbox` and dispatch every pending or retryable-failed
   * channel delivery once per `alertDeliveryId`.
   */
  async dispatchPending(options?: {
    tenantId?: string;
    limit?: number;
    includeMaxedFailed?: boolean;
  }): Promise<DispatchOutboxResult> {
    const filter = options?.tenantId ? { tenantId: options.tenantId } : {};
    const limit = options?.limit ?? this.batchSize;
    const records = await this.docs.find<QuotaAlertOutboxRecord>(
      QUOTA_COLLECTIONS.alertOutbox,
      filter,
      { limit, sort: { occurredAtMs: 1 } },
    );

    let processedAlerts = 0;
    let delivered = 0;
    let skippedNoChannel = 0;
    let awaitingAck = 0;
    let failed = 0;
    let alreadyAcked = 0;

    for (const record of records) {
      let touched = false;
      const channelEntries = Object.entries(record.channels ?? {});

      for (const [channel, delivery] of channelEntries) {
        if (delivery.status === 'delivered' || delivery.status === 'skipped_no_channel') {
          alreadyAcked += 1;
          continue;
        }
        if (
          delivery.status === 'failed' &&
          !options?.includeMaxedFailed &&
          delivery.attempts >= this.maxAttempts
        ) {
          continue;
        }

        touched = true;
        const alertDeliveryId =
          delivery.alertDeliveryId || `${record.alertId}:${channel}`;

        try {
          const outcome = await this.deliverChannel(record, channel, alertDeliveryId);
          if (outcome.status === 'awaiting_ack') {
            awaitingAck += 1;
            continue;
          }
          const persisted = await this.ackChannelDelivery({
            alertId: record.alertId,
            channel,
            alertDeliveryId,
            status: outcome.status,
            ...(outcome.status === 'skipped_no_channel' && outcome.reason
              ? { lastError: outcome.reason }
              : {}),
          });
          if (!persisted) {
            alreadyAcked += 1;
          } else if (outcome.status === 'delivered') {
            delivered += 1;
          } else {
            skippedNoChannel += 1;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger?.warn('Quota alert channel delivery failed', {
            alertId: record.alertId,
            channel,
            alertDeliveryId,
            error: message,
          });
          await this.ackChannelDelivery({
            alertId: record.alertId,
            channel,
            alertDeliveryId,
            status: 'failed',
            lastError: message,
          });
          failed += 1;
        }
      }

      if (touched) {
        processedAlerts += 1;
      }
    }

    return {
      processedAlerts,
      delivered,
      skippedNoChannel,
      awaitingAck,
      failed,
      alreadyAcked,
    };
  }

  private async deliverChannel(
    record: QuotaAlertOutboxRecord,
    channel: string,
    alertDeliveryId: string,
  ): Promise<QuotaChannelDeliveryOutcome> {
    if (channel === 'audit') {
      if (!this.authAudit) {
        return { status: 'skipped_no_channel', reason: 'audit_store_not_configured' };
      }
      await this.authAudit.record({
        action: record.eventName,
        actorUserId: 'system:quota-alert-worker',
        targetUserId: record.scopeKey,
        tenantId: record.tenantId,
        metadata: {
          alertId: record.alertId,
          alertDeliveryId,
          severity: record.severity,
          projectId: record.projectId,
          scopeKey: record.scopeKey,
          summary: record.summary,
          ...(record.resource ? { resource: record.resource } : {}),
          ...(record.metric ? { metric: record.metric } : {}),
          ...(record.windowBucketKey ? { windowBucketKey: record.windowBucketKey } : {}),
          ...(record.resetGeneration !== undefined
            ? { resetGeneration: String(record.resetGeneration) }
            : {}),
          ...(record.thresholdPct !== undefined
            ? { thresholdPct: String(record.thresholdPct) }
            : {}),
          ...(record.alertGeneration !== undefined
            ? { alertGeneration: String(record.alertGeneration) }
            : {}),
        },
      });
      return { status: 'delivered' };
    }

    if (channel === 'activity' || channel === 'studio') {
      const sink = channel === 'activity' ? this.activitySink : this.studioSink;
      if (!sink) {
        return {
          status: 'skipped_no_channel',
          reason: `${channel}_sink_not_configured`,
        };
      }
      const route = resolveActivityRoute(record);
      return sink.deliver({
        alertDeliveryId,
        alertId: record.alertId,
        eventName: record.eventName,
        severity: record.severity,
        audience: route.audience,
        tenantId: record.tenantId,
        projectId: record.projectId,
        scopeType: route.scopeType,
        scopeId: route.scopeId,
        scopeKey: record.scopeKey,
        ...(route.targetUserId ? { targetUserId: route.targetUserId } : {}),
        link: route.link,
        summary: record.summary,
        occurredAtMs: record.occurredAtMs,
      });
    }

    if (channel === 'notifier') {
      const route = resolveActivityRoute(record);
      // ADR-0056 / ADR-0076 §7: personal user quota alerts stay in the user's
      // session ONLY — zero ops-channel Telegram spam.
      if (route.scopeType === 'user') {
        return {
          status: 'skipped_no_channel',
          reason: 'user_scope_personal_session_only',
        };
      }
      if (!this.notifier || !this.isNotifierChannelAvailable()) {
        return {
          status: 'skipped_no_channel',
          reason: 'no_notifier_channel_configured',
        };
      }
      const event: Omit<NotificationEvent, 'id' | 'emittedAt'> & { source?: string } = {
        title: `Quota alert: ${record.eventName}`,
        body: record.summary,
        severity: mapSeverity(record.severity),
        audience: 'plugins-only',
        code: record.eventName,
        source: 'quota-governance',
        action: { url: route.link, label: 'Open quotas' },
        entityRef: { kind: 'quota_scope', id: record.scopeKey },
        metadata: {
          fundingClass: 'platform_system',
          alertId: record.alertId,
          alertDeliveryId,
          tenantId: record.tenantId,
          projectId: record.projectId,
          scopeKey: record.scopeKey,
          audience: route.audience,
          ...(record.resource ? { resource: record.resource } : {}),
          ...(record.metric ? { metric: record.metric } : {}),
          ...(record.windowBucketKey ? { windowBucketKey: record.windowBucketKey } : {}),
          ...(record.thresholdPct !== undefined ? { thresholdPct: record.thresholdPct } : {}),
        },
      };
      await this.notifier.notify(event);
      if (this.confirmNotifierDelivery) {
        const confirmation = await this.confirmNotifierDelivery(
          event,
          alertDeliveryId,
          record,
        );
        if (confirmation.skippedNoChannel) {
          return {
            status: 'skipped_no_channel',
            reason: confirmation.reason ?? 'no_notifier_channel_configured',
          };
        }
        if (!confirmation.confirmed) {
          return { status: 'awaiting_ack' };
        }
      }
      return { status: 'delivered' };
    }

    return {
      status: 'skipped_no_channel',
      reason: `unsupported_channel:${channel}`,
    };
  }
}
