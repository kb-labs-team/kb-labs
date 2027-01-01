/**
 * @module @kb-labs/core-platform/quotas/errors
 *
 * Typed error helpers, envelope constructors, and caller redaction for
 * `KB_QUOTA_EXCEEDED` (ADR-0075 Rev 10).
 */

import { createErrorEnvelope } from '../error-envelope/catalog.js';
import {
  ErrorEnvelopeError,
  type ErrorAction,
  type ErrorEnvelope,
} from '../error-envelope/types.js';
import type { ValidatedErrorEnvelope } from '../error-envelope/validated-envelope.js';
import type { QuotaExceededDetails } from './types.js';

export type QuotaExceededEnvelope = ValidatedErrorEnvelope & {
  code: 'KB_QUOTA_EXCEEDED';
  details: QuotaExceededDetails;
};

export interface CreateQuotaExceededEnvelopeOptions {
  correlationId?: string;
  message?: string;
  hint?: string;
  cause?: string;
  actions?: ErrorAction[];
}

/**
 * Build a validated `KB_QUOTA_EXCEEDED` error envelope carrying typed
 * `QuotaExceededDetails`.
 */
export function createQuotaExceededEnvelope(
  details: QuotaExceededDetails,
  opts: CreateQuotaExceededEnvelopeOptions = {},
): QuotaExceededEnvelope {
  const envelopeDetails = {
    scopeType: details.scopeType,
    ...(details.scopeId !== undefined ? { scopeId: details.scopeId } : {}),
    resource: details.resource,
    metric: details.metric,
    window: details.window,
    ...(details.effectiveLimit !== undefined
      ? { effectiveLimit: details.effectiveLimit }
      : {}),
    ...(details.settled !== undefined ? { settled: details.settled } : {}),
    ...(details.held !== undefined ? { held: details.held } : {}),
    ...(details.available !== undefined ? { available: details.available } : {}),
    resetsAt: details.resetsAt,
    parentHealth: details.parentHealth,
    retryable: false as const,
    recoveryActions: [...details.recoveryActions],
  };

  return createErrorEnvelope('KB_QUOTA_EXCEEDED', {
    details: envelopeDetails,
    ...(opts.correlationId ? { correlationId: opts.correlationId } : {}),
    ...(opts.message ? { message: opts.message } : {}),
    ...(opts.hint ? { hint: opts.hint } : {}),
    ...(opts.cause ? { cause: opts.cause } : {}),
    ...(opts.actions ? { actions: opts.actions } : {}),
  }) as QuotaExceededEnvelope;
}

/**
 * Narrow an unknown thrown value or serialized envelope to a
 * `KB_QUOTA_EXCEEDED` error containing structured `QuotaExceededDetails`.
 */
export function isQuotaExceededError(
  err: unknown,
): err is
  | (ErrorEnvelopeError & {
      envelope: ErrorEnvelope & {
        code: 'KB_QUOTA_EXCEEDED';
        details: QuotaExceededDetails;
      };
    })
  | (ErrorEnvelope & {
      code: 'KB_QUOTA_EXCEEDED';
      details: QuotaExceededDetails;
    }) {
  if (typeof err !== 'object' || err === null) {
    return false;
  }

  const envelope =
    err instanceof ErrorEnvelopeError
      ? err.envelope
      : 'envelope' in err &&
          typeof err.envelope === 'object' &&
          err.envelope !== null
        ? (err.envelope as Record<string, unknown>)
        : (err as Record<string, unknown>);

  if (envelope.code !== 'KB_QUOTA_EXCEEDED') {
    return false;
  }

  const details = envelope.details;
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return false;
  }

  const d = details as Record<string, unknown>;
  return (
    typeof d.scopeType === 'string' &&
    typeof d.resource === 'string' &&
    typeof d.metric === 'string' &&
    typeof d.window === 'string' &&
    typeof d.resetsAt === 'string' &&
    typeof d.parentHealth === 'string' &&
    d.retryable === false &&
    Array.isArray(d.recoveryActions)
  );
}

/**
 * Redact company/ancestor numeric quota amounts for callers outside the scope.
 * Preserves qualitative `parentHealth`, `resetsAt`, `scopeType`, `resource`,
 * `metric`, `window`, `retryable: false`, and `recoveryActions`.
 */
export function redactQuotaDetailsForCaller(
  details: QuotaExceededDetails,
  isOwnScope: boolean,
): QuotaExceededDetails {
  if (isOwnScope) {
    return {
      ...details,
      recoveryActions: [...details.recoveryActions],
    };
  }

  return {
    scopeType: details.scopeType,
    resource: details.resource,
    metric: details.metric,
    window: details.window,
    resetsAt: details.resetsAt,
    parentHealth: details.parentHealth,
    retryable: false,
    recoveryActions: [...details.recoveryActions],
  };
}
