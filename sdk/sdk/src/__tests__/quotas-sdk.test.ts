import { describe, expect, it, vi } from 'vitest';
import { platformContext, type PluginServices } from '@kb-labs/plugin-contracts';
import {
  ErrorEnvelopeError,
  createQuotaExceededEnvelope,
  isQuotaExceededError,
  toErrorEnvelope,
  useQuotas,
  type CallerQuotaStatus,
  type IQuotasClient,
  type QuotaExceededDetails,
} from '../index.js';
import * as Hooks from '../hooks/index.js';

const sampleDetails: QuotaExceededDetails = {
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
};

describe('SDK quotas exports & useQuotas hook', () => {
  it('re-exports ErrorEnvelopeError, toErrorEnvelope, isQuotaExceededError, and createQuotaExceededEnvelope', () => {
    const envelope = createQuotaExceededEnvelope(sampleDetails, {
      message: 'Daily LLM token quota exceeded',
    });

    expect(envelope.code).toBe('KB_QUOTA_EXCEEDED');
    expect(envelope.details.resource).toBe('llm');
    expect(envelope.details.metric).toBe('llm.tokens');
    expect(envelope.details.retryable).toBe(false);

    const err = new ErrorEnvelopeError(envelope);
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ErrorEnvelopeError);
    expect(err.message).toBe('Daily LLM token quota exceeded');
    expect(err.envelope).toBe(envelope);

    expect(toErrorEnvelope(err)).toEqual(envelope);
    expect(toErrorEnvelope(envelope)).toEqual(envelope);

    expect(isQuotaExceededError(err)).toBe(true);
    if (isQuotaExceededError(err)) {
      expect(err.envelope.details.scopeType).toBe('project');
      expect(err.envelope.details.resetsAt).toBe('2027-01-02T00:00:00.000Z');
      expect(err.envelope.details.parentHealth).toBe('healthy');
    }

    expect(isQuotaExceededError(envelope)).toBe(true);
    if (isQuotaExceededError(envelope) && !(envelope instanceof ErrorEnvelopeError)) {
      expect(envelope.details.recoveryActions).toEqual(['request_boost']);
    }
  });

  it('rejects non-quota errors and malformed envelopes in isQuotaExceededError', () => {
    expect(isQuotaExceededError(null)).toBe(false);
    expect(isQuotaExceededError(undefined)).toBe(false);
    expect(isQuotaExceededError('KB_QUOTA_EXCEEDED')).toBe(false);
    expect(isQuotaExceededError(new Error('ordinary failure'))).toBe(false);
    expect(
      isQuotaExceededError({
        code: 'KB_AUTH_FORBIDDEN',
        details: sampleDetails,
      }),
    ).toBe(false);
    expect(
      isQuotaExceededError({
        code: 'KB_QUOTA_EXCEEDED',
        details: {
          ...sampleDetails,
          retryable: true,
        },
      }),
    ).toBe(false);
    expect(
      isQuotaExceededError({
        code: 'KB_QUOTA_EXCEEDED',
        details: {},
      }),
    ).toBe(false);
  });

  it('exposes useQuotas from both root and hooks entrypoints', () => {
    expect(Hooks.useQuotas).toBe(useQuotas);
  });

  it('returns null gracefully from useQuotas().getStatus() when platform.quotas is absent', async () => {
    const emptyPlatform = {} as PluginServices;
    await expect(
      platformContext.run(emptyPlatform, () => useQuotas().getStatus()),
    ).resolves.toBeNull();
    await expect(
      platformContext.run(emptyPlatform, () =>
        useQuotas().getStatus({ resource: 'llm', projectId: 'proj-1' }),
      ),
    ).resolves.toBeNull();
    await expect(useQuotas().getStatus()).resolves.toBeNull();
  });

  it('delegates read-only getStatus calls to platform.quotas when configured', async () => {
    const status: CallerQuotaStatus = {
      items: [
        {
          scopeType: 'project',
          scopeId: 'proj-1',
          resource: 'llm',
          metric: 'llm.tokens',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '1000',
          settled: '850',
          held: '0',
          available: '150',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 85,
          resetsAt: '2027-01-02T00:00:00.000Z',
        },
      ],
      parentHealth: 'healthy',
      evaluatedAtMs: 1_700_000_000_000,
    };
    const getStatus = vi.fn(async () => status);
    const quotas: IQuotasClient = { getStatus };
    const platformWithQuotas = { quotas } as unknown as PluginServices;

    const result = await platformContext.run(platformWithQuotas, () =>
      useQuotas().getStatus({ resource: 'llm', projectId: 'proj-1' }),
    );

    expect(result).toBe(status);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledWith({
      resource: 'llm',
      projectId: 'proj-1',
    });
  });
});
