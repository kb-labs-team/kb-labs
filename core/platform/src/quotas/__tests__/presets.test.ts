import { describe, expect, it } from 'vitest';
import { NANO_PER_USD } from '../femto-math.js';
import { QUOTA_PRESETS, getQuotaPreset, type QuotaPresetId } from '../presets.js';

const GIB = 1024n * 1024n * 1024n;
const PRESET_IDS: QuotaPresetId[] = ['monitor-only', 'balanced-team', 'strict-sandbox'];

describe('quota presets catalog', () => {
  it('defines all three canonical presets with matching ids and metadata', () => {
    expect(Object.keys(QUOTA_PRESETS).sort()).toEqual([...PRESET_IDS].sort());
    for (const id of PRESET_IDS) {
      const preset = QUOTA_PRESETS[id];
      expect(preset.presetId).toBe(id);
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.description.length).toBeGreaterThan(0);
      expect(preset.policies).toHaveLength(5);
    }
  });

  it('configures expected scopes, metrics, windows, and deny unpriced policy for every preset', () => {
    const expectedShape = [
      { scopeType: 'tenant', resource: 'llm', metric: 'ai.cost_nano_usd', window: 'calendar_month' },
      { scopeType: 'project_default', resource: 'llm', metric: 'ai.cost_nano_usd', window: 'calendar_month' },
      { scopeType: 'user_default', resource: 'llm', metric: 'ai.cost_nano_usd', window: 'day' },
      { scopeType: 'project_default', resource: 'vectorStore', metric: 'vectorStore.stored_vectors', window: 'gauge' },
      { scopeType: 'project_default', resource: 'storage', metric: 'storage.stored_bytes', window: 'gauge' },
    ];

    for (const id of PRESET_IDS) {
      const preset = QUOTA_PRESETS[id];
      const shape = preset.policies.map(({ scopeType, resource, metric, window }) => ({
        scopeType,
        resource,
        metric,
        window,
      }));
      expect(shape).toEqual(expectedShape);

      for (const policy of preset.policies) {
        expect(policy.unpricedModelPolicy).toBe('deny');
        expect(policy.limitCanonical).toMatch(/^[1-9]\d*$/);
      }
    }
  });

  it('sets exact canonical limits, modes, and thresholds for monitor-only', () => {
    const preset = QUOTA_PRESETS['monitor-only'];
    expect(preset.policies.map((p) => p.mode)).toEqual(['warn', 'warn', 'warn', 'warn', 'warn']);
    expect(preset.policies.map((p) => p.thresholdsPct)).toEqual([
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
    ]);
    expect(preset.policies.map((p) => p.limitCanonical)).toEqual([
      (500n * NANO_PER_USD).toString(),
      (100n * NANO_PER_USD).toString(),
      (25n * NANO_PER_USD).toString(),
      '500000',
      (20n * GIB).toString(),
    ]);
  });

  it('sets exact canonical limits, modes, and thresholds for balanced-team', () => {
    const preset = QUOTA_PRESETS['balanced-team'];
    expect(preset.policies.map((p) => p.mode)).toEqual(['hard', 'hard', 'hard', 'hard', 'hard']);
    expect(preset.policies.map((p) => p.thresholdsPct)).toEqual([
      [80, 100],
      [80, 100],
      [80, 100],
      [80, 100],
      [80, 100],
    ]);
    expect(preset.policies.map((p) => p.limitCanonical)).toEqual([
      (250n * NANO_PER_USD).toString(),
      (60n * NANO_PER_USD).toString(),
      (15n * NANO_PER_USD).toString(),
      '250000',
      (10n * GIB).toString(),
    ]);
  });

  it('sets exact canonical limits, modes, and thresholds for strict-sandbox', () => {
    const preset = QUOTA_PRESETS['strict-sandbox'];
    expect(preset.policies.map((p) => p.mode)).toEqual(['hard', 'hard', 'hard', 'hard', 'hard']);
    expect(preset.policies.map((p) => p.thresholdsPct)).toEqual([
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
      [50, 80, 100],
    ]);
    expect(preset.policies.map((p) => p.limitCanonical)).toEqual([
      (50n * NANO_PER_USD).toString(),
      (15n * NANO_PER_USD).toString(),
      (5n * NANO_PER_USD).toString(),
      '50000',
      (2n * GIB).toString(),
    ]);
  });

  it('monotonically tightens limits from monitor-only to balanced-team to strict-sandbox', () => {
    const monitor = QUOTA_PRESETS['monitor-only'].policies;
    const balanced = QUOTA_PRESETS['balanced-team'].policies;
    const strict = QUOTA_PRESETS['strict-sandbox'].policies;

    for (let i = 0; i < monitor.length; i++) {
      expect(BigInt(monitor[i]!.limitCanonical)).toBeGreaterThan(
        BigInt(balanced[i]!.limitCanonical),
      );
      expect(BigInt(balanced[i]!.limitCanonical)).toBeGreaterThan(
        BigInt(strict[i]!.limitCanonical),
      );
    }
  });

  it('getQuotaPreset returns matching definition and throws RangeError for unknown ids', () => {
    for (const id of PRESET_IDS) {
      expect(getQuotaPreset(id)).toBe(QUOTA_PRESETS[id]);
    }
    expect(() => getQuotaPreset('nonexistent' as QuotaPresetId)).toThrow(RangeError);
  });
});
