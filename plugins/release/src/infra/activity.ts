/**
 * Best-effort high-level domain Activity event emitter for `@kb-labs/release`.
 *
 * Emits ONLY domain lifecycle milestones (never per-step workflow logs):
 *  - `release.planned`
 *  - `release.delivered`
 *  - `release.promoted`
 *  - `release.smoke.completed`
 *  - `release.rolled_back`
 *
 * Defensive by design: if the platform Activity adapter is absent, unconfigured,
 * throws, or rejects, the error is swallowed (optionally logged at warn level)
 * so a release operation never fails due to Activity emission.
 */

import { useActivity } from '@kb-labs/sdk';
import type { PluginLogger } from '../core/types.js';

export interface ActivityReferenceInput {
  kind: string;
  id: string;
  label: string;
  url?: string;
}

export type ActivityPublisherLike = {
  publishEvent(input: {
    type: string;
    summary: string;
    references?: ActivityReferenceInput[];
    activityId?: string;
    requestKey: string;
  }): Promise<unknown>;
};

export const RELEASE_ACTIVITY_EVENTS = {
  PLANNED: 'release.planned',
  DELIVERED: 'release.delivered',
  PROMOTED: 'release.promoted',
  SMOKE_COMPLETED: 'release.smoke.completed',
  ROLLED_BACK: 'release.rolled_back',
} as const;

export type ReleaseActivityEventType =
  typeof RELEASE_ACTIVITY_EVENTS[keyof typeof RELEASE_ACTIVITY_EVENTS];

export const ALL_RELEASE_ACTIVITY_EVENTS: readonly ReleaseActivityEventType[] = [
  RELEASE_ACTIVITY_EVENTS.PLANNED,
  RELEASE_ACTIVITY_EVENTS.DELIVERED,
  RELEASE_ACTIVITY_EVENTS.PROMOTED,
  RELEASE_ACTIVITY_EVENTS.SMOKE_COMPLETED,
  RELEASE_ACTIVITY_EVENTS.ROLLED_BACK,
] as const;

export interface EmitReleaseActivityOptions {
  /** Explicit activity sink (used in tests or injected callers). */
  activity?: ActivityPublisherLike;
  /** Optional logger for non-fatal warning messages. */
  logger?: PluginLogger;
  /** Optional Activity record ID to associate the event with. */
  activityId?: string;
  /** Optional idempotency key; auto-generated when omitted. */
  requestKey?: string;
  /** Optional structured references (version, trainId, target, runId, etc.). */
  references?: ActivityReferenceInput[];
}

export interface EmitReleaseActivityResult {
  emitted: boolean;
  type: ReleaseActivityEventType;
  reason?: string;
}

function buildRequestKey(type: ReleaseActivityEventType, explicit?: string): string {
  if (explicit?.trim()) {
    return explicit.trim();
  }
  return `${type}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Emit a single high-level release domain event to the platform Activity bus.
 * Never throws under any circumstance.
 */
export async function emitReleaseActivity(
  type: ReleaseActivityEventType,
  summary: string,
  options: EmitReleaseActivityOptions = {},
): Promise<EmitReleaseActivityResult> {
  let sink: ActivityPublisherLike | undefined = options.activity;
  if (!sink) {
    try {
      sink = useActivity();
    } catch {
      return { emitted: false, type, reason: 'activity-unavailable' };
    }
  }

  if (!sink) {
    return { emitted: false, type, reason: 'activity-unavailable' };
  }
  if (typeof sink.publishEvent !== 'function') {
    return { emitted: false, type, reason: 'activity-missing-publishEvent' };
  }

  try {
    await sink.publishEvent({
      type,
      summary,
      ...(options.activityId ? { activityId: options.activityId } : {}),
      ...(options.references && options.references.length > 0
        ? { references: options.references }
        : {}),
      requestKey: buildRequestKey(type, options.requestKey),
    });
    return { emitted: true, type };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    options.logger?.warn?.(`Best-effort release activity emission failed for "${type}"`, {
      type,
      reason,
    });
    return { emitted: false, type, reason };
  }
}
