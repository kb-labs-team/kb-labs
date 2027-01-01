/**
 * Shared quota helpers for agent execution loops and runner settlement.
 *
 * Uses `@kb-labs/sdk` canonical quota error guards and envelope helpers
 * (ADR-0076 Rev 10).
 */

import {
  ErrorEnvelopeError,
  isQuotaExceededError,
  toErrorEnvelope,
  type CallerQuotaStatus,
  type ErrorEnvelope,
  type QuotaExceededDetails,
} from '@kb-labs/sdk';

export type QuotaExceededHookPayload = QuotaExceededDetails & {
  envelope: ErrorEnvelope;
};

/**
 * Extract typed `QuotaExceededDetails` + canonical `ErrorEnvelope` when an
 * unknown error represents `KB_QUOTA_EXCEEDED`. Returns `null` otherwise.
 */
export function extractQuotaExceededPayload(
  error: unknown,
): QuotaExceededHookPayload | null {
  if (!isQuotaExceededError(error)) {
    return null;
  }
  const envelope =
    error instanceof ErrorEnvelopeError
      ? error.envelope
      : toErrorEnvelope(error);
  const details = (
    error instanceof ErrorEnvelopeError ? error.envelope.details : error.details
  ) as QuotaExceededDetails;
  return {
    ...details,
    envelope,
  };
}

/**
 * Deduplicates approaching-quota notifications per `(resource, metric)` within
 * a single agent run.
 */
export function createApproachingQuotaTracker(thresholdPercent = 80) {
  const notifiedKeys = new Set<string>();

  return {
    /**
     * Returns `true` if at least one `(resource, metric)` item newly crossed
     * `>= thresholdPercent` and has not been reported yet in this run.
     */
    shouldNotify(status: CallerQuotaStatus | null | undefined): boolean {
      if (!status || !Array.isArray(status.items)) {
        return false;
      }
      let newlyCrossed = false;
      for (const item of status.items) {
        if (
          typeof item.percentUsed === 'number' &&
          Number.isFinite(item.percentUsed) &&
          item.percentUsed >= thresholdPercent
        ) {
          const key = `${item.resource}:${item.metric}`;
          if (!notifiedKeys.has(key)) {
            notifiedKeys.add(key);
            newlyCrossed = true;
          }
        }
      }
      return newlyCrossed;
    },
  };
}
