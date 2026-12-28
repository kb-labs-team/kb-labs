import { describe, expect, it } from 'vitest';
import en from '../../../locales/en.json' with { type: 'json' };
import ru from '../../../locales/ru.json' with { type: 'json' };
import { resolveReleaseTab } from '../../../src/studio/components/release-ui-logic.js';
import {
  formatDeltaBadge,
  formatRateWithDenominator,
  isReliableSample,
  resolveOverviewHealthSummary,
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
      rollbackCount: 0,
      rollbackSuccessRate: { value: null, numerator: 0, denominator: 0 },
      medianMs: 120_000,
      p95Ms: 240_000,
      maxMs: 300_000,
    },
    priorWindowMetrics: null,
    deltas: {
      firstPassSuccessRate: 0.1,
      effectiveSuccessRate: 0.05,
      retryRecoveryRate: null,
      changeFailureRate: -0.05,
      medianMs: -30_000,
    },
    matrix: [],
    failureTaxonomy: [],
    executions: [],
    ...overrides,
  };
}

describe('Reliability UI logic & EN/RU parity (S-465.5)', () => {
  // case: S-465.5
  it('resolves reliability tab cleanly', () => {
    expect(resolveReleaseTab('reliability')).toBe('reliability');
  });

  // case: S-465.5
  it('formats explicit denominators and honest overview summary without composite scores', () => {
    expect(formatRateWithDenominator({ value: 0.8, numerator: 8, denominator: 10 })).toBe('80% (8/10)');
    expect(formatRateWithDenominator({ value: null, numerator: 0, denominator: 0 })).toBe('— (n=0)');
    expect(formatDeltaBadge(0.1)).toBe('+10 pp');
    expect(formatDeltaBadge(-0.05)).toBe('-5 pp');
    expect(formatDeltaBadge(null)).toBeNull();
    expect(isReliableSample(makeResponse({ sampleSize: 4, healthState: 'insufficient-data' }))).toBe(false);
    expect(isReliableSample(makeResponse({ sampleSize: 5, healthState: 'ok' }))).toBe(true);

    expect(
      resolveOverviewHealthSummary(
        makeResponse({ storageStatus: 'unavailable', healthState: 'degraded', metrics: null, sampleSize: 0 }),
      ),
    ).toMatchObject({ kind: 'degraded' });

    expect(
      resolveOverviewHealthSummary(
        makeResponse({ healthState: 'insufficient-data', sampleSize: 2 }),
      ),
    ).toMatchObject({ kind: 'insufficient-data', sampleSize: 2 });

    expect(resolveOverviewHealthSummary(makeResponse({}))).toMatchObject({
      kind: 'ok',
      firstPassText: '80% (8/10)',
      retryRecoveryText: '50% (1/2)',
      rollbackCount: 0,
    });
  });

  // case: S-465.5
  it('keeps complete EN/RU reliability keys with Slavic plurals and canonical terms', () => {
    const reliabilityKeys = Object.keys(en.ui).filter((k) => k.startsWith('reliability.') || k === 'page.tabs.reliability');
    expect(reliabilityKeys.length).toBeGreaterThanOrEqual(20);
    for (const key of reliabilityKeys) {
      expect(en.ui[key as keyof typeof en.ui]?.trim().length).toBeGreaterThan(0);
      expect(ru.ui[key as keyof typeof ru.ui]?.trim().length).toBeGreaterThan(0);
    }

    expect(ru.ui['page.tabs.reliability']).toBe('Надёжность');
    expect(ru.ui['reliability.executions.count']).toContain('one {');
    expect(ru.ui['reliability.executions.count']).toContain('few {');
    expect(ru.ui['reliability.executions.count']).toContain('many {');
  });
});
