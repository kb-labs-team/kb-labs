import { describe, expect, it } from 'vitest';
import { classifyFailure, decideRetry, isConfirmedZeroLiabilityError } from './index.js';

describe('classifyFailure', () => {
  it('does not classify stderr text as a failure', () => {
    const failure = classifyFailure({ message: 'diagnostic on stderr' }, { source: 'command' });
    expect(failure.kind).toBe('command');
    expect(failure.transient).toBe(false);
  });

  it('classifies structured network errors', () => {
    const failure = classifyFailure({ message: 'registry unavailable', code: 'NETWORK_UNAVAILABLE', kind: 'network' }, { source: 'command' });
    expect(failure).toMatchObject({ kind: 'network', code: 'NETWORK_UNAVAILABLE', transient: true });
  });

  it.each([
    'KB_QUOTA_EXCEEDED',
    'KB_QUOTA_UNPRICED_MODEL',
    'KB_QUOTA_INPUT_BOUND_UNAVAILABLE',
    'KB_QUOTA_INVALID_CORRECTION',
    'KB_QUOTA_CAPABILITY_UNSUPPORTED',
    'KB_QUOTA_BOOST_REQUEST_STALE',
    'KB_QUOTA_CUSTOM_FUTURE_CODE',
  ])('classifies %s as permanent non-retryable before 429/message heuristics', (code) => {
    const err = Object.assign(new Error('429 quota exceeded'), {
      code,
      status: 429,
      kind: 'rate_limit' as const,
      zeroLiabilityConfirmed: true,
    });
    const failure = classifyFailure(err, { source: 'transport' });
    expect(failure.code).toBe(code);
    expect(failure.transient).toBe(false);
    expect(failure.retrySafety).toBe('never');
    expect(failure.kind).toBe(code === 'KB_QUOTA_INVALID_CORRECTION' ? 'validation' : 'configuration');
    expect(decideRetry({ failure, attempt: 0, idempotent: true })).toEqual({
      retry: false,
      reason: 'policy_denied',
      delayMs: 0,
    });
  });

  it('recognizes zeroLiabilityConfirmed on transient errors when postWrite is not true', () => {
    const safe = classifyFailure({ message: 'server error', status: 500, zeroLiabilityConfirmed: true });
    expect(safe.transient).toBe(true);
    expect(safe.retrySafety).toBe('safe');

    const unsafe = classifyFailure({ message: 'server error', status: 500, zeroLiabilityConfirmed: true, postWrite: true });
    expect(unsafe.transient).toBe(true);
    expect(unsafe.retrySafety).toBe('requires_idempotency');
  });
});

describe('isConfirmedZeroLiabilityError', () => {
  it('returns true for ECONNREFUSED, ENOTFOUND, explicit flag, and safe upstream statuses', () => {
    expect(isConfirmedZeroLiabilityError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isConfirmedZeroLiabilityError({ code: 'ENOTFOUND' })).toBe(true);
    expect(isConfirmedZeroLiabilityError({ message: 'custom', zeroLiabilityConfirmed: true })).toBe(true);
    for (const status of [400, 401, 403, 404, 429, 503]) {
      expect(isConfirmedZeroLiabilityError({ status })).toBe(true);
      expect(isConfirmedZeroLiabilityError({ statusCode: status })).toBe(true);
      expect(isConfirmedZeroLiabilityError({ response: { status } })).toBe(true);
    }
  });

  it('returns false for KB_QUOTA_*, postWrite=true, timeouts, ECONNRESET, generic 500, and non-objects', () => {
    expect(isConfirmedZeroLiabilityError({ code: 'KB_QUOTA_EXCEEDED', status: 429, zeroLiabilityConfirmed: true })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ code: 'KB_QUOTA_UNPRICED_MODEL', zeroLiabilityConfirmed: true })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ status: 503, postWrite: true })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ zeroLiabilityConfirmed: true, postWrite: true })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ status: 500 })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ code: 'ETIMEDOUT' })).toBe(false);
    expect(isConfirmedZeroLiabilityError({ code: 'ECONNRESET' })).toBe(false);
    expect(isConfirmedZeroLiabilityError(new Error('503 Service Unavailable'))).toBe(false);
    expect(isConfirmedZeroLiabilityError(null)).toBe(false);
    expect(isConfirmedZeroLiabilityError('error')).toBe(false);
  });
});

describe('decideRetry', () => {
  it('does not retry command failures under the implicit policy', () => {
    const failure = classifyFailure({ message: 'checks failed', kind: 'command' }, { source: 'command' });
    expect(decideRetry({ failure, attempt: 0 }).retry).toBe(false);
  });

  it('does not retry unsafe network failures without idempotency', () => {
    const failure = classifyFailure({ message: 'connection reset', code: 'ECONNRESET' }, { source: 'execution', phase: 'response' });
    expect(decideRetry({ failure, attempt: 0 }).reason).toBe('not_idempotent');
  });

  it('retries a safe dispatch network failure', () => {
    const failure = classifyFailure({ message: 'connection refused', code: 'ECONNREFUSED' }, { source: 'execution', phase: 'dispatch' });
    expect(decideRetry({ failure, attempt: 0 }).retry).toBe(true);
  });

  it('denies retry for KB_QUOTA_* codes even when retryOn includes the failure kind', () => {
    const failure = classifyFailure({ code: 'KB_QUOTA_EXCEEDED', status: 429, message: 'quota exceeded' });
    expect(decideRetry({
      failure,
      attempt: 0,
      policy: { retryOn: ['rate_limit', 'configuration', 'validation'] },
    })).toEqual({
      retry: false,
      reason: 'policy_denied',
      delayMs: 0,
    });
  });

  it('denies unknown execution failures by default but honors explicit workflow retryOn overrides', () => {
    const failure = classifyFailure(new Error('retry fixture'), { source: 'execution', phase: 'response' });
    expect(decideRetry({ failure, attempt: 0 }).retry).toBe(false);
    expect(decideRetry({
      failure,
      attempt: 0,
      policy: { maxAttempts: 4, retryOn: ['infrastructure', 'unknown', 'command'] },
    }).retry).toBe(true);
  });
});
