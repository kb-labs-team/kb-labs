import { describe, expect, it } from 'vitest';
import {
  ErrorEnvelopeError,
  createQuotaExceededEnvelope,
  type CallerQuotaStatus,
  type QuotaExceededDetails,
} from '@kb-labs/sdk';
import {
  createApproachingQuotaTracker,
  extractQuotaExceededPayload,
} from '../quota-helpers.js';

function makeDetails(overrides: Partial<QuotaExceededDetails> = {}): QuotaExceededDetails {
  return {
    scopeType: 'project',
    scopeId: 'proj-1',
    resource: 'llm',
    metric: 'llm.tokens',
    window: 'day',
    effectiveLimit: '1000',
    settled: '1000',
    held: '0',
    available: '0',
    resetsAt: '2027-01-02T00:00:00.000Z',
    parentHealth: 'healthy',
    retryable: false,
    recoveryActions: ['request_boost'],
    ...overrides,
  };
}

describe('quota-helpers', () => {
  describe('extractQuotaExceededPayload', () => {
    it('returns null for non-quota errors', () => {
      expect(extractQuotaExceededPayload(new Error('boom'))).toBeNull();
      expect(extractQuotaExceededPayload(null)).toBeNull();
      expect(extractQuotaExceededPayload(undefined)).toBeNull();
    });

    it('extracts details and envelope from ErrorEnvelopeError', () => {
      const details = makeDetails();
      const envelope = createQuotaExceededEnvelope(details, { message: 'Limit reached' });
      const payload = extractQuotaExceededPayload(new ErrorEnvelopeError(envelope));
      expect(payload).not.toBeNull();
      expect(payload?.resource).toBe('llm');
      expect(payload?.metric).toBe('llm.tokens');
      expect(payload?.envelope).toEqual(envelope);
    });

    it('extracts details and envelope from raw quota error envelope object', () => {
      const details = makeDetails({ resource: 'storage', metric: 'storage.stored_bytes', window: 'gauge' });
      const envelope = createQuotaExceededEnvelope(details, { message: 'Storage full' });
      const payload = extractQuotaExceededPayload(envelope);
      expect(payload).not.toBeNull();
      expect(payload?.resource).toBe('storage');
      expect(payload?.metric).toBe('storage.stored_bytes');
      expect(payload?.envelope.code).toBe('KB_QUOTA_EXCEEDED');
    });
  });

  describe('createApproachingQuotaTracker', () => {
    it('deduplicates notifications per (resource, metric) and honors threshold', () => {
      const tracker = createApproachingQuotaTracker(80);
      expect(tracker.shouldNotify(null)).toBe(false);
      expect(tracker.shouldNotify(undefined)).toBe(false);

      const below: CallerQuotaStatus = {
        parentHealth: 'healthy',
        evaluatedAtMs: 1,
        items: [
          {
            scopeType: 'user',
            scopeId: 'u-1',
            resource: 'llm',
            metric: 'llm.tokens',
            window: 'day',
            mode: 'hard',
            effectiveLimit: '1000',
            settled: '790',
            held: '0',
            available: '210',
            providerMismatchDebt: '0',
            policyOverage: '0',
            percentUsed: 79,
            resetsAt: 'never',
          },
        ],
      };
      expect(tracker.shouldNotify(below)).toBe(false);

      const llm85: CallerQuotaStatus = {
        ...below,
        items: [{ ...below.items[0]!, settled: '850', available: '150', percentUsed: 85 }],
      };
      expect(tracker.shouldNotify(llm85)).toBe(true);
      expect(tracker.shouldNotify(llm85)).toBe(false);

      const withStorage: CallerQuotaStatus = {
        ...llm85,
        items: [
          ...llm85.items,
          {
            ...llm85.items[0]!,
            resource: 'storage',
            metric: 'storage.stored_bytes',
            window: 'gauge',
            percentUsed: 81,
          },
        ],
      };
      expect(tracker.shouldNotify(withStorage)).toBe(true);
      expect(tracker.shouldNotify(withStorage)).toBe(false);
    });
  });
});
