import { describe, expect, it } from 'vitest';
import {
  computeOverallSloStatus,
  extractReleaseSloSlice,
  formatSloValue,
  sloStatusToTone,
  type ReleaseSloSnapshotInput,
} from '../reliability-logic.js';

describe('reliability-logic Release SLO helpers', () => {
  it('formats SLO values and maps statuses to Studio tones', () => {
    expect(formatSloValue(null, 'min')).toBe('—');
    expect(formatSloValue(18.5, 'min')).toBe('18.5 min');
    expect(formatSloValue(95, 'pct')).toBe('95%');
    expect(formatSloValue(4.2, 'gb')).toBe('4.2 GB');
    expect(formatSloValue(2, 'count')).toBe('2');

    expect(sloStatusToTone('GREEN')).toBe('success');
    expect(sloStatusToTone('WARN')).toBe('warning');
    expect(sloStatusToTone('BREACH')).toBe('error');
    expect(sloStatusToTone('NO_DATA')).toBe('muted');
  });

  it('computes overall status from metric statuses', () => {
    expect(computeOverallSloStatus([])).toBe('NO_DATA');
    expect(computeOverallSloStatus(['NO_DATA'])).toBe('NO_DATA');
    expect(computeOverallSloStatus(['GREEN', 'NO_DATA'])).toBe('GREEN');
    expect(computeOverallSloStatus(['GREEN', 'WARN'])).toBe('WARN');
    expect(computeOverallSloStatus(['WARN', 'BREACH'])).toBe('BREACH');
  });

  it('extracts only release-group metrics in canonical order and ignores ci/resources', () => {
    const snapshot: ReleaseSloSnapshotInput = {
      schemaVersion: 'kb.ci-slo-snapshot/v1',
      generatedAt: '2026-12-30T10:00:00.000Z',
      repo: 'kb-labs-team/kb-labs',
      windowDays: 7,
      overallStatus: 'BREACH',
      metrics: [
        {
          id: 'cache_usage_gb',
          group: 'resources',
          label: 'Cache usage',
          value: 9.2,
          unit: 'gb',
          status: 'BREACH',
          target: 5,
          warn: 6.5,
          breach: 8,
          consecutiveBreaches: 3,
        },
        {
          id: 'rollback_mttr_min',
          group: 'release',
          label: 'Rollback MTTR',
          value: 1.5,
          unit: 'min',
          status: 'GREEN',
          target: 2,
          warn: 5,
          breach: 10,
        },
        {
          id: 'canary_e2e_p50_min',
          group: 'release',
          label: 'Canary end-to-end p50',
          value: 24,
          unit: 'min',
          status: 'WARN',
          target: 18,
          warn: 22,
          breach: 30,
        },
      ],
    };

    const slice = extractReleaseSloSlice(snapshot);
    expect(slice).not.toBeNull();
    expect(slice?.tiles.map((t) => t.id)).toEqual([
      'canary_e2e_p50_min',
      'rollback_mttr_min',
    ]);
    expect(slice?.overallStatus).toBe('WARN');
    expect(slice?.hasWarn).toBe(true);
    expect(slice?.hasBreach).toBe(false);
    expect(slice?.consecutiveBreachIds).toEqual([]);
  });

  it('returns null when snapshot is missing or has no release metrics', () => {
    expect(extractReleaseSloSlice(null)).toBeNull();
    expect(
      extractReleaseSloSlice({
        schemaVersion: 'kb.ci-slo-snapshot/v1',
        generatedAt: '2026-12-30T10:00:00.000Z',
        repo: 'kb-labs-team/kb-labs',
        windowDays: 7,
        overallStatus: 'GREEN',
        metrics: [
          {
            id: 'flake_rate_pct',
            group: 'ci',
            label: 'Flake rate',
            value: 0.5,
            unit: 'pct',
            status: 'GREEN',
            target: 1,
            warn: 1.5,
            breach: 3,
          },
        ],
      }),
    ).toBeNull();
  });
});
