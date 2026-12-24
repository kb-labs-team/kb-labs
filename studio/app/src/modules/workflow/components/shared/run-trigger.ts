/**
 * Reconciles workflow run origin and actor across TableView and Run Details.
 *
 * Scheduled handler cron runs may arrive with `trigger.type === 'manual'` and no
 * `trigger.actor`, while carrying `metadata.scheduledBy === 'cron'` or
 * `metadata.cronJobId` / `metadata.cronId`. Always inspect metadata first so
 * scheduled runs never render as `manual` or `unknown`.
 */

import type { WorkflowRun } from '@kb-labs/workflow-contracts';

type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

export interface ResolvedRunTrigger {
  origin: string;
  originLabel: string;
  actor: string | null;
  triggeredByLabel: string;
}

function readStringField(obj: Record<string, unknown> | undefined, key: string): string | null {
  if (!obj) {
    return null;
  }
  const value = obj[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function labelForOrigin(origin: string, t: TranslateFn): string {
  switch (origin) {
    case 'schedule':
    case 'cron':
      return t('workflow.runs.trigger.schedule', undefined, 'Schedule');
    case 'manual':
      return t('workflow.runs.trigger.manual', undefined, 'Manual');
    case 'webhook':
    case 'api':
      return t('workflow.runs.trigger.webhook', undefined, 'Webhook');
    default:
      return origin;
  }
}

export function resolveRunTrigger(run: Pick<WorkflowRun, 'trigger' | 'metadata'>, t: TranslateFn): ResolvedRunTrigger {
  const metadata = run.metadata as Record<string, unknown> | undefined;
  const payload = run.trigger?.payload as Record<string, unknown> | undefined;
  const scheduledBy = readStringField(metadata, 'scheduledBy');
  const cronId =
    readStringField(metadata, 'cronJobId') ??
    readStringField(metadata, 'cronId') ??
    readStringField(payload, 'cronJobId') ??
    readStringField(payload, 'cronId');
  const rawType = typeof run.trigger?.type === 'string' ? run.trigger.type.trim().toLowerCase() : '';
  const explicitActor = typeof run.trigger?.actor === 'string' && run.trigger.actor.trim().length > 0
    ? run.trigger.actor.trim()
    : null;

  const isScheduled =
    scheduledBy === 'cron' ||
    Boolean(cronId) ||
    rawType === 'schedule' ||
    rawType === 'cron';

  if (isScheduled) {
    const originLabel = labelForOrigin('schedule', t);
    const actor = explicitActor ?? cronId ?? t('workflow.runs.trigger.cron', undefined, 'cron');
    return {
      origin: 'schedule',
      originLabel,
      actor,
      triggeredByLabel: actor,
    };
  }

  const origin = rawType || 'unknown';
  const originLabel = origin === 'unknown'
    ? t('workflow.runs.unknownActor', undefined, 'unknown')
    : labelForOrigin(origin, t);
  const triggeredByLabel = explicitActor ?? originLabel;

  return {
    origin,
    originLabel,
    actor: explicitActor,
    triggeredByLabel,
  };
}
