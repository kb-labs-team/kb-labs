import { describe, expect, it } from 'vitest';
import {
  annotateUpstreamError,
  asNonNegativeFiniteNumber,
  extractCostUsd,
  isZeroLiabilityUpstreamError,
} from './openai-utils.js';

describe('openai-utils', () => {
  describe('asNonNegativeFiniteNumber', () => {
    it('returns non-negative finite numbers unchanged', () => {
      expect(asNonNegativeFiniteNumber(0)).toBe(0);
      expect(asNonNegativeFiniteNumber(42)).toBe(42);
      expect(asNonNegativeFiniteNumber(0.12345)).toBe(0.12345);
    });

    it('rejects negative numbers, non-finite values, and non-numbers', () => {
      expect(asNonNegativeFiniteNumber(-0.001)).toBeUndefined();
      expect(asNonNegativeFiniteNumber(Number.NaN)).toBeUndefined();
      expect(asNonNegativeFiniteNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
      expect(asNonNegativeFiniteNumber(Number.NEGATIVE_INFINITY)).toBeUndefined();
      expect(asNonNegativeFiniteNumber('42')).toBeUndefined();
      expect(asNonNegativeFiniteNumber(null)).toBeUndefined();
      expect(asNonNegativeFiniteNumber(undefined)).toBeUndefined();
      expect(asNonNegativeFiniteNumber({})).toBeUndefined();
    });
  });

  describe('extractCostUsd', () => {
    it('parses valid decimal USD strings including up to 15 fractional digits', () => {
      expect(extractCostUsd('0')).toEqual({ costUsdString: '0', costUsdNumber: 0 });
      expect(extractCostUsd('  12.3456  ')).toEqual({
        costUsdString: '12.3456',
        costUsdNumber: 12.3456,
      });
      expect(extractCostUsd('0.000000000000001')).toEqual({
        costUsdString: '0.000000000000001',
        costUsdNumber: 1e-15,
      });
    });

    it('rejects invalid, negative, scientific-notation, and over-precision strings', () => {
      expect(extractCostUsd('')).toEqual({});
      expect(extractCostUsd('   ')).toEqual({});
      expect(extractCostUsd('-0.01')).toEqual({});
      expect(extractCostUsd('1e-6')).toEqual({});
      expect(extractCostUsd('0.1234567890123456')).toEqual({});
      expect(extractCostUsd('NaN')).toEqual({});
      expect(extractCostUsd('Infinity')).toEqual({});
      expect(extractCostUsd('abc')).toEqual({});
    });

    it('extracts non-negative finite numbers with exact string only when decimal-formatted', () => {
      expect(extractCostUsd(0)).toEqual({ costUsdString: '0', costUsdNumber: 0 });
      expect(extractCostUsd(0.025)).toEqual({ costUsdString: '0.025', costUsdNumber: 0.025 });
      expect(extractCostUsd(1e-10)).toEqual({ costUsdNumber: 1e-10 });
    });

    it('returns empty object for negative, non-finite, and non-numeric values', () => {
      expect(extractCostUsd(-1)).toEqual({});
      expect(extractCostUsd(Number.NaN)).toEqual({});
      expect(extractCostUsd(Number.POSITIVE_INFINITY)).toEqual({});
      expect(extractCostUsd(null)).toEqual({});
      expect(extractCostUsd(undefined)).toEqual({});
      expect(extractCostUsd({})).toEqual({});
    });
  });

  describe('isZeroLiabilityUpstreamError', () => {
    it('returns false when postWrite is true or error is not an object', () => {
      expect(isZeroLiabilityUpstreamError({ status: 429 }, true)).toBe(false);
      expect(isZeroLiabilityUpstreamError({ status: 429, postWrite: true })).toBe(false);
      expect(isZeroLiabilityUpstreamError(null)).toBe(false);
      expect(isZeroLiabilityUpstreamError(undefined)).toBe(false);
      expect(isZeroLiabilityUpstreamError('ECONNREFUSED')).toBe(false);
      expect(isZeroLiabilityUpstreamError(429)).toBe(false);
    });

    it('returns false for KB_QUOTA_* error codes even with zero-liability HTTP status', () => {
      expect(isZeroLiabilityUpstreamError({ code: 'KB_QUOTA_EXCEEDED', status: 429 })).toBe(false);
      expect(isZeroLiabilityUpstreamError({ code: 'kb_quota_denied', status: 403 })).toBe(false);
      expect(isZeroLiabilityUpstreamError({ cause: { code: 'KB_QUOTA_TIMEOUT' }, status: 503 })).toBe(false);
    });

    it('matches zero-liability HTTP statuses from status, statusCode, and response.status', () => {
      for (const status of [400, 401, 403, 404, 429, 503]) {
        expect(isZeroLiabilityUpstreamError({ status })).toBe(true);
        expect(isZeroLiabilityUpstreamError({ statusCode: status })).toBe(true);
        expect(isZeroLiabilityUpstreamError({ response: { status } })).toBe(true);
      }
      for (const status of [408, 422, 500, 502, 504]) {
        expect(isZeroLiabilityUpstreamError({ status })).toBe(false);
      }
    });

    it('matches ECONNREFUSED and ENOTFOUND network codes on error or cause', () => {
      expect(isZeroLiabilityUpstreamError({ code: 'ECONNREFUSED' })).toBe(true);
      expect(isZeroLiabilityUpstreamError({ code: 'enotfound' })).toBe(true);
      expect(isZeroLiabilityUpstreamError({ cause: { code: 'ECONNREFUSED' } })).toBe(true);
      expect(isZeroLiabilityUpstreamError({ cause: { code: 'enotfound' } })).toBe(true);
      expect(isZeroLiabilityUpstreamError({ code: 'ETIMEDOUT' })).toBe(false);
      expect(isZeroLiabilityUpstreamError({ cause: { code: 'ECONNRESET' } })).toBe(false);
    });

    it('falls back to explicit zeroLiabilityConfirmed flag when no status/code matches', () => {
      expect(isZeroLiabilityUpstreamError({ zeroLiabilityConfirmed: true })).toBe(true);
      expect(isZeroLiabilityUpstreamError({ zeroLiabilityConfirmed: false })).toBe(false);
      expect(isZeroLiabilityUpstreamError({})).toBe(false);
    });
  });

  describe('annotateUpstreamError', () => {
    it('mutates eligible error objects to set zeroLiabilityConfirmed = true', () => {
      const err: { status: number; zeroLiabilityConfirmed?: boolean } = { status: 429 };
      const result = annotateUpstreamError(err);

      expect(result.zeroLiabilityConfirmed).toBe(true);
      expect(result.error).toBe(err);
      expect(err.zeroLiabilityConfirmed).toBe(true);
    });

    it('preserves already-confirmed errors without failing', () => {
      const err = { status: 503, zeroLiabilityConfirmed: true };
      const result = annotateUpstreamError(err);

      expect(result.zeroLiabilityConfirmed).toBe(true);
      expect(err.zeroLiabilityConfirmed).toBe(true);
    });

    it('handles frozen error objects gracefully', () => {
      const err = Object.freeze({ status: 400 });
      const result = annotateUpstreamError(err);

      expect(result.zeroLiabilityConfirmed).toBe(true);
      expect(result.error).toBe(err);
      expect(Object.isFrozen(err)).toBe(true);
    });

    it('leaves ineligible and postWrite errors untouched', () => {
      const err: { status: number; zeroLiabilityConfirmed?: boolean } = { status: 500 };
      expect(annotateUpstreamError(err)).toEqual({ error: err, zeroLiabilityConfirmed: false });
      expect(err.zeroLiabilityConfirmed).toBeUndefined();

      const rateLimitErr: { status: number; zeroLiabilityConfirmed?: boolean } = { status: 429 };
      expect(annotateUpstreamError(rateLimitErr, true)).toEqual({
        error: rateLimitErr,
        zeroLiabilityConfirmed: false,
      });
      expect(rateLimitErr.zeroLiabilityConfirmed).toBeUndefined();
    });
  });
});
