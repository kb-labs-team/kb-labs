import { describe, expect, it } from 'vitest';
import {
  buildReliabilityCliCommand,
  failureClassBarColor,
  failureClassTagVariant,
  formatAttemptRunUrl,
  formatDeltaBadge,
  formatRatePercent,
  formatRateWithDenominator,
  formatRollbackSummary,
  isReliableSample,
  localizeReliabilityEvent,
  outcomeTone,
  resolveOverviewHealthSummary,
  resolveReliabilityHealthTone,
} from '../../../src/studio/components/reliability-logic.js';
import type { ReliabilityAnalyticsResponse } from '../../../src/contracts/schema/reliability.schema.js';

function makeResponse(
  overrides: Partial<ReliabilityAnalyticsResponse>,
): ReliabilityAnalyticsResponse {
  return {
    storageStatus: 'available',
    healthState: 'ok',
    window: '30d',
    windowStart: '2026-11-27T12:00:00.000Z',
    windowEnd: '2026-12-27T12:00:00.000Z',
    lastSyncedAt: '2026-12-27T11:30:00.000Z',
    stale: false,
    minSampleSize: 5,
    sampleSize: 10,
    repo: 'acme/demo',
    metrics: {
      sampleSize: 10,
      firstPassSuccessRate: { value: 0.8, numerator: 8, denominator: 10 },
      effectiveSuccessRate: { value: 0.9, numerator: 9, denominator: 10 },
      retryRecoveryRate: { value: 0.5, numerator: 1, denominator: 2 },
      changeFailureRate: { value: 0.1, numerator: 1, denominator: 10 },
      rollbackCount: 1,
      rollbackSuccessRate: { value: 1, numerator: 1, denominator: 1 },
      medianMs: 120_000,
      p95Ms: 240_000,
      maxMs: 300_000,
    },
    priorWindowMetrics: null,
    deltas: null,
    matrix: [],
    failureTaxonomy: [],
    executions: [],
    ...overrides,
  };
}

describe('reliability-logic pure helpers (S-465.5)', () => {
  it('formats rates, percentages, and deltas without fabricating values', () => {
    expect(formatRateWithDenominator({ value: 0.75, numerator: 3, denominator: 4 })).toBe('75% (3/4)');
    expect(formatRateWithDenominator({ value: null, numerator: 0, denominator: 0 })).toBe('— (n=0)');
    expect(formatRateWithDenominator(null)).toBe('— (n=0)');

    expect(formatRatePercent({ value: 0.666, numerator: 2, denominator: 3 })).toBe('67%');
    expect(formatRatePercent({ value: null, numerator: 0, denominator: 0 })).toBe('—');

    expect(formatDeltaBadge(0.08)).toBe('+8 pp');
    expect(formatDeltaBadge(-0.12)).toBe('-12 pp');
    expect(formatDeltaBadge(0)).toBe('0 pp');
    expect(formatDeltaBadge(Number.NaN)).toBeNull();
    expect(formatDeltaBadge(undefined)).toBeNull();
  });

  it('evaluates sample reliability and overview health summary honestly', () => {
    expect(resolveOverviewHealthSummary(null)).toBeNull();
    expect(isReliableSample(null)).toBe(false);
    expect(isReliableSample(makeResponse({ storageStatus: 'unavailable' }))).toBe(false);
    expect(isReliableSample(makeResponse({ sampleSize: 4 }))).toBe(false);
    expect(isReliableSample(makeResponse({ sampleSize: 5, healthState: 'ok' }))).toBe(true);

    expect(
      resolveOverviewHealthSummary(
        makeResponse({ storageStatus: 'unavailable', healthState: 'degraded', metrics: null }),
      ),
    ).toEqual({ kind: 'degraded', healthTone: 'warning' });
    expect(
      resolveOverviewHealthSummary(
        makeResponse({ healthState: 'insufficient-data', sampleSize: 2, stale: true }),
      ),
    ).toEqual({ kind: 'insufficient-data', sampleSize: 2, minSampleSize: 5, stale: true, healthTone: 'default' });
    expect(resolveOverviewHealthSummary(makeResponse({}))).toEqual({
      kind: 'ok',
      firstPassText: '80% (8/10)',
      retryRecoveryText: '50% (1/2)',
      rollbackCount: 1,
      sampleSize: 10,
      stale: false,
      healthTone: 'warning',
    });

    // Honest health tone: 27% first-pass MUST be error, never green!
    expect(
      resolveReliabilityHealthTone(
        makeResponse({
          metrics: {
            ...makeResponse({}).metrics!,
            firstPassSuccessRate: { value: 15 / 56, numerator: 15, denominator: 56 },
            effectiveSuccessRate: { value: 0.7, numerator: 39, denominator: 56 },
          },
        }),
      ),
    ).toBe('error');

    // Clean rollback copy (no nested parentheses on zero)
    expect(formatRollbackSummary(0, { value: null, numerator: 0, denominator: 0 }, 'en')).toBe('Rollbacks 0');
    expect(formatRollbackSummary(0, { value: null, numerator: 0, denominator: 0 }, 'ru')).toBe('Откаты 0');
    expect(formatRollbackSummary(2, { value: 1, numerator: 2, denominator: 2 }, 'en')).toBe('Rollbacks 2 (100% ok)');

    // Non-green failure taxonomy bars
    for (const fc of ['package-content', 'ci-infrastructure', 'environment', 'policy-gate', 'suspected-flake', 'test-harness', 'unknown'] as const) {
      expect(failureClassBarColor(fc)).not.toMatch(/green|success|#[0-9a-f]{3,6}/i);
    }

    // Attempt-specific GitHub Actions run URL
    expect(
      formatAttemptRunUrl({
        runUrl: 'https://github.com/acme/demo/actions/runs/52118170509',
        attempt: 2,
      }),
    ).toBe('https://github.com/acme/demo/actions/runs/52118170509/attempts/2');

    // Structured event localization
    expect(
      localizeReliabilityEvent(
        { kind: 'retried', attempt: 2, summary: 'raw' },
        (_k, _p, fallback) => fallback ?? _k,
      ),
    ).toBe('Retry attempt #2 started');
  });

  it('maps outcome tones, failure class variants, and CLI inspection command', () => {
    expect(outcomeTone('success')).toBe('success');
    expect(outcomeTone('failure')).toBe('error');
    expect(outcomeTone('timed_out')).toBe('error');
    expect(outcomeTone('cancelled')).toBe('warning');
    expect(outcomeTone('in_progress')).toBe('info');
    expect(outcomeTone('skipped')).toBe('default');

    expect(failureClassTagVariant('package-content')).toBe('error');
    expect(failureClassTagVariant('policy-gate')).toBe('error');
    expect(failureClassTagVariant('ci-infrastructure')).toBe('warning');
    expect(failureClassTagVariant('environment')).toBe('warning');
    expect(failureClassTagVariant('test-harness')).toBe('warning');
    expect(failureClassTagVariant('suspected-flake')).toBe('info');
    expect(failureClassTagVariant('unknown')).toBe('default');

    expect(buildReliabilityCliCommand({ operation: 'publish', channel: 'canary' })).toBe(
      'kb release reliability show --window 30d --channel canary --operation publish',
    );
    expect(buildReliabilityCliCommand({ operation: 'unknown', channel: 'unknown' })).toBe(
      'kb release reliability show --window 30d',
    );
  });
});
