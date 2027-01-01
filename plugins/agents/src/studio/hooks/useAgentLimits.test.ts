import { describe, expect, it } from 'vitest';
import { formatResetRelative, getTightestRemainingPercent, needsBackgroundLimitsRefresh } from './useAgentLimits.js';

describe('studio/hooks/useAgentLimits', () => {
  it('formats relative reset times in English and Russian', () => {
    const in15Min = new Date(Date.now() + 15 * 60_000).toISOString();
    expect(formatResetRelative(in15Min, 'en')).toMatch(/^\d+m$/);
    expect(formatResetRelative(in15Min, 'ru')).toMatch(/^\d+м$/);

    const in4Hours = new Date(Date.now() + 4 * 3600_000).toISOString();
    expect(formatResetRelative(in4Hours, 'en')).toMatch(/^\d+h$/);
    expect(formatResetRelative(in4Hours, 'ru')).toMatch(/^\d+ч$/);

    const past = new Date(Date.now() - 60_000).toISOString();
    expect(formatResetRelative(past, 'en')).toBeNull();
    expect(formatResetRelative('not-a-date', 'ru')).toBeNull();
    expect(formatResetRelative(undefined, 'ru')).toBeNull();
  });

  it('computes the tightest numeric remaining percent across bottlenecks', () => {
    expect(getTightestRemainingPercent(null)).toBeNull();
    expect(getTightestRemainingPercent({
      schemaVersion: 1,
      snapshots: [],
      effective: { state: 'unknown', bottlenecks: [] },
    })).toBeNull();
    expect(getTightestRemainingPercent({
      schemaVersion: 1,
      snapshots: [],
      effective: {
        state: 'available',
        bottlenecks: [
          { source: 'agy', scope: 'runner', windowId: 'five-hour', remainingPercent: 80 },
          { source: 'agy', scope: 'runner', windowId: 'weekly', remainingPercent: 18 },
        ],
      },
    })).toBe(18);
  });

  it('determines when background limits refresh should fire', () => {
    expect(needsBackgroundLimitsRefresh(null)).toBe(false);
    expect(needsBackgroundLimitsRefresh({
      schemaVersion: 1,
      snapshots: [],
      effective: { state: 'unknown', bottlenecks: [] },
    })).toBe(false);

    expect(needsBackgroundLimitsRefresh({
      schemaVersion: 1,
      snapshots: [{
        schemaVersion: 1,
        source: 'agy',
        scope: 'runner',
        enforcement: 'advisory',
        status: 'ok',
        stale: false,
        windows: [],
      }],
      effective: { state: 'available', bottlenecks: [] },
    })).toBe(false);

    expect(needsBackgroundLimitsRefresh({
      schemaVersion: 1,
      snapshots: [{
        schemaVersion: 1,
        source: 'codex',
        scope: 'runner',
        enforcement: 'advisory',
        status: 'unsupported',
        stale: false,
        windows: [],
      }],
      effective: { state: 'unknown', bottlenecks: [] },
    })).toBe(false);

    expect(needsBackgroundLimitsRefresh({
      schemaVersion: 1,
      snapshots: [{
        schemaVersion: 1,
        source: 'agy',
        scope: 'runner',
        enforcement: 'advisory',
        status: 'unavailable',
        stale: false,
        code: 'limits_not_checked',
        windows: [],
      }],
      effective: { state: 'unknown', bottlenecks: [] },
    })).toBe(true);

    expect(needsBackgroundLimitsRefresh({
      schemaVersion: 1,
      snapshots: [{
        schemaVersion: 1,
        source: 'agy',
        scope: 'runner',
        enforcement: 'advisory',
        status: 'ok',
        stale: true,
        windows: [],
      }],
      effective: { state: 'available', bottlenecks: [] },
    })).toBe(true);
  });
});
