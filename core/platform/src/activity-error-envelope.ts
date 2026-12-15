import { ActivityError } from './activity.js';
import { createErrorEnvelope, type ErrorEnvelope, type PlatformErrorCode } from './error-envelope/index.js';

/** Translate Activity failures to the shared platform error contract. */
export function activityErrorEnvelope(error: ActivityError, correlationId?: string): ErrorEnvelope {
  const codes: Record<string, PlatformErrorCode> = {
    CONFLICT: 'KB_ACTIVITY_CONFLICT', EXPIRED: 'KB_ACTIVITY_EXPIRED',
    FORBIDDEN: 'KB_ACTIVITY_FORBIDDEN', INVALID_INPUT: 'KB_ACTIVITY_INVALID_INPUT',
    NOT_FOUND: 'KB_ACTIVITY_NOT_FOUND', UNAUTHENTICATED: 'KB_ACTIVITY_UNAUTHENTICATED',
    UNAVAILABLE: 'KB_ACTIVITY_UNAVAILABLE', RESYNC_REQUIRED: 'KB_ACTIVITY_RESYNC_REQUIRED',
  };
  const envelope = createErrorEnvelope(codes[error.code] ?? 'KB_ACTIVITY_INVALID_INPUT', {
    message: error.message, hint: error.hint, ...(correlationId ? { correlationId } : {}),
  });
  const details = Object.fromEntries(Object.entries(error.details ?? {})
    .filter((entry): entry is [string, string | number | boolean] =>
      ['string', 'number', 'boolean'].includes(typeof entry[1]))
    .map(([key, value]) => [key, String(value)]));
  return { ...envelope, ...(Object.keys(details).length ? { details } : {}) };
}
