import { describe, expect, it } from 'vitest';
import { buildReport } from '../src/report.js';

describe('Project spend', () => {
  // case: S-370.4
  it('keeps category totals separate from model totals and marks unattributed calls', () => {
    const rows = [{ date: '2026-12-01', breakdown: 'model-a', count: 2, metrics: { pricedCount: 1, pricedCostUsd: 2, totalTokens: 30 } }];
    const categories: NonNullable<Parameters<typeof buildReport>[2]> = [
      { date: '2026-12-01', breakdown: 'main', count: 1, metrics: { pricedCount: 1, pricedCostUsd: 2, totalTokens: 20 } },
      { date: '2026-12-01', breakdown: 'safety', count: 1, metrics: { pricedCount: 0, totalTokens: 10 } },
    ];
    const report = buildReport(rows, { days: 1, endDate: '2026-12-01', runId: 'run-1' }, categories);
    expect(report.current.calls).toBe(2);
    expect(report.categories).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: 'main', calls: 1, usd: 2 }),
      expect.objectContaining({ category: 'safety', calls: 1, usd: null }),
    ]));
    expect(report.runId).toBe('run-1');
  });

  // case: S-121.9
  it('compares adjacent UTC periods and accounts for models that disappeared', () => {
    const rows: Parameters<typeof buildReport>[0] = [
      { date: '2026-11-30', breakdown: 'A', count: 1, metrics: { pricedCount: 1, pricedCostUsd: 4 } },
      { date: '2026-11-30', breakdown: 'B', count: 1, metrics: { pricedCount: 1, pricedCostUsd: 3 } },
      { date: '2026-12-01', breakdown: 'A', count: 2, metrics: { pricedCount: 2, pricedCostUsd: 9, totalTokens: 98 } },
    ];
    const report = buildReport(rows, { days: 1, endDate: '2026-12-01' });
    expect(report.changeUsd).toBe(2);
    expect(report.models.map(row => row.changeUsd)).toEqual([5, -3]);
    const selected = buildReport(rows, { days: 1, endDate: '2026-12-01', model: 'A' });
    expect(selected.models).toHaveLength(1);
    expect(selected.previous.usd).toBe(4);
    expect(selected.daily[0]).toMatchObject({ date: '2026-12-01', tokens: 98, calls: 2 });
  });

  // case: S-121.9
  it('separates free, unpriced and missing data and excludes old fallback estimates', () => {
    const report = buildReport([
      { date: '2026-12-01', count: 1, metrics: { estimatedCost: 150 } },
      { date: '2026-12-01', breakdown: 'free', count: 1, metrics: { pricedCount: 1, pricedCostUsd: 0 } },
      { date: '2026-12-01', breakdown: 'stream', count: 2 },
    ], { days: 7, endDate: '2026-12-01' });
    expect(report.models.find(row => row.model === 'free')?.changeUsd).toBeNull();
    expect(report.current).toMatchObject({ calls: 4, priced: 1, usd: 0 });
    expect(report.changeUsd).toBeNull();
    expect(report.daily).toHaveLength(7);
    expect(report.daily[0]?.usd).toBeNull();
    expect(report.models.find(row => row.model === 'stream')?.current.usd).toBeNull();
  });
});
