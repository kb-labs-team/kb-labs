import { describe, expect, it } from 'vitest';
import { buildThrottledTickSet, formatDaysToQuota } from '../src/studio/types.js';

describe('ops studio helpers', () => {
  it('caps absurd days-to-quota estimates above 10 years as >10y / Stable', () => {
    expect(formatDaysToQuota(4200)).toEqual({ value: '>10y', stable: true });
    expect(formatDaysToQuota(3650)).toEqual({ value: '~3650d', stable: false });
    expect(formatDaysToQuota(42)).toEqual({ value: '~42d', stable: false });
    expect(formatDaysToQuota(null)).toBeNull();
  });

  it('throttles dense chart X-axis labels to at most 5 stops including endpoints', () => {
    const labels = Array.from({ length: 24 }, (_, i) => `12/${String(i + 1).padStart(2, '0')} 10:00`);
    const ticks = buildThrottledTickSet(labels, 5);
    expect(ticks.size).toBeLessThanOrEqual(5);
    expect(ticks.size).toBeGreaterThanOrEqual(4);
    expect(ticks.has(labels[0]!)).toBe(true);
    expect(ticks.has(labels[labels.length - 1]!)).toBe(true);
  });
});
