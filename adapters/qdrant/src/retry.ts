/**
 * @module @kb-labs/adapters-qdrant/retry
 * Exponential-backoff retry logic for transient Qdrant errors.
 *
 * Retryable error codes / status codes:
 *   - ECONNREFUSED  – Qdrant not yet reachable (startup, restart)
 *   - ETIMEDOUT     – network or request timeout
 *   - ECONNRESET    – connection reset by peer (proxy / load-balancer glitch)
 *   - ENOTFOUND     – DNS hiccup (transient in cloud environments)
 *   - HTTP 503      – Service Unavailable (Qdrant overloaded / restarting)
 *   - HTTP 429      – Too Many Requests (rate-limited; also worth retrying)
 *   - HTTP 502 / 504 – upstream gateway errors (common behind a proxy)
 */

import { classifyFailure } from '@kb-labs/sdk/adapters';

/** Options for {@link withRetry}. */
export interface RetryOptions {
  /**
   * Maximum number of *attempts* (first call + retries).
   * @default 4
   */
  maxAttempts?: number;

  /**
   * Base delay in milliseconds between attempts.
   * Actual delay = `baseDelayMs * 2^(attempt - 1)` + jitter.
   * @default 200
   */
  baseDelayMs?: number;

  /**
   * Maximum delay cap in milliseconds (prevents runaway back-off).
   * @default 10_000
   */
  maxDelayMs?: number;

  /**
   * Extra predicate called after built-in checks.
   * Return `true` to treat the error as retryable.
   */
  isRetryable?: (error: unknown) => boolean;

  /**
   * Optional callback invoked before each retry sleep.
   * Useful for logging / metrics.
   */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;

  /**
   * Optional AbortSignal to cancel pending retry sleeps immediately.
   */
  signal?: AbortSignal;
}

/**
 * Determine whether `error` represents a transient, retryable failure.
 *
 * Checks:
 *  1. Node.js network error codes (`error.code`)
 *  2. HTTP response status (`error.status`, `error.statusCode`,
 *     `error.response?.status`)
 *  3. Error message substrings as a last resort
 */
export function isTransientError(error: unknown): boolean {
  return classifyFailure(error, { source: 'transport', phase: 'dispatch' }).transient;
}

function createAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

/**
 * Extract a Retry-After hint in milliseconds if present on the error.
 * @internal
 */
function extractRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const typed = error as {
    retryAfterMs?: unknown;
    headers?: Record<string, unknown> | { get?: (name: string) => string | null };
    response?: {
      headers?: Record<string, unknown> | { get?: (name: string) => string | null };
    };
  };

  if (
    typeof typed.retryAfterMs === 'number' &&
    Number.isFinite(typed.retryAfterMs) &&
    typed.retryAfterMs >= 0
  ) {
    return typed.retryAfterMs;
  }

  const headers = typed.headers ?? typed.response?.headers;
  if (!headers) {
    return undefined;
  }

  let rawHeader: unknown;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    rawHeader = (headers as { get: (name: string) => string | null }).get('retry-after');
  } else {
    const rec = headers as Record<string, unknown>;
    rawHeader = rec['retry-after'] ?? rec['Retry-After'];
  }

  if (typeof rawHeader === 'string' && rawHeader.trim().length > 0) {
    const seconds = Number(rawHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    const parsedDate = Date.parse(rawHeader);
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  } else if (typeof rawHeader === 'number' && Number.isFinite(rawHeader) && rawHeader >= 0) {
    return Math.ceil(rawHeader * 1000);
  }

  return undefined;
}

/**
 * Sleep for `ms` milliseconds, rejecting promptly if `signal` aborts.
 * @internal
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Compute the delay before the next attempt using bounded-jitter exponential
 * back-off with a non-zero minimum floor: `[minFloor, capped]`.
 * Honors `retryAfterMs` (capped at `maxDelayMs`) when provided.
 * @internal
 */
function computeDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) {
    return Math.min(Math.max(0, Math.floor(retryAfterMs)), maxDelayMs);
  }
  // attempt is 0-indexed here (0 = first retry after the initial failure)
  const exponential = baseDelayMs * Math.pow(2, attempt);
  const capped = Math.min(exponential, maxDelayMs);
  if (capped <= 0) {
    return 0;
  }
  const minFloor = Math.min(capped, Math.max(1, Math.floor(capped * 0.1)));
  return minFloor + Math.floor(Math.random() * (capped - minFloor + 1));
}

/**
 * Wrap an async operation with exponential-backoff retry on transient errors.
 *
 * Only errors identified as transient (ECONNREFUSED, ETIMEDOUT, 503, etc.)
 * are retried.  All other errors are re-thrown immediately.
 *
 * @param fn         The async operation to execute.
 * @param options    Retry configuration.
 * @returns          The resolved value of `fn`.
 * @throws           The last error if all attempts are exhausted, or the
 *                   first non-transient error encountered.
 *
 * @example
 * ```ts
 * const results = await withRetry(
 *   () => this.client.search(this.collectionName, params),
 *   { maxAttempts: 4, baseDelayMs: 200, maxDelayMs: 10_000 }
 * );
 * ```
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 10_000;
  const { isRetryable: extraIsRetryable, onRetry, signal } = options;

  if (maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be >= 1, got ${maxAttempts}`);
  }

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      const retryable =
        isTransientError(error) || (extraIsRetryable?.(error) ?? false);

      // Non-transient error — rethrow immediately without retrying
      if (!retryable) {
        throw error;
      }

      // Last attempt exhausted — rethrow
      if (attempt >= maxAttempts) {
        break;
      }

      // Compute backoff delay (attempt - 1 = retry index)
      const delayMs = computeDelay(
        attempt - 1,
        baseDelayMs,
        maxDelayMs,
        extractRetryAfterMs(error),
      );

      onRetry?.(error, attempt, delayMs);

      await sleep(delayMs, signal);
    }
  }

  throw lastError;
}
