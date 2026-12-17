import { describe, expect, it } from 'vitest';
import type { HistoricalDataPoint } from '@kb-labs/studio-data-client';
import { mergeMetricHistory } from '../activity-timeline-data';

describe('mergeMetricHistory', () => {
  // case: S-120.12
  it('keeps unmatched samples without inventing zero values', () => {
    const requests: HistoricalDataPoint[] = [
      { timestamp: 1_000, value: 10 },
      { timestamp: 2_000, value: 20 },
    ];
    const errors: HistoricalDataPoint[] = [{ timestamp: 3_000, value: 2 }];

    expect(mergeMetricHistory(requests, errors)).toEqual([
      { timestamp: 1_000, time: expect.any(String), Requests: 10 },
      { timestamp: 2_000, time: expect.any(String), Requests: 20 },
      { timestamp: 3_000, time: expect.any(String), Errors: 2 },
    ]);
  });
});
