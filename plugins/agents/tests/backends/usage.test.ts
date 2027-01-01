import { describe, expect, it } from 'vitest';
import { turnDelta, vendorUsage } from '../../src/backends/usage.js';

describe('vendorUsage', () => {
  it('accepts valid non-negative safe integers', () => {
    expect(vendorUsage({ inputTokens: 120, outputTokens: 45, cachedInputTokens: 60 })).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      cachedInputTokens: 60,
    });
  });

  it('drops non-object, negative, fractional, NaN, and unsafe values', () => {
    expect(vendorUsage(null)).toEqual({
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
    expect(vendorUsage('invalid')).toEqual({
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
    expect(vendorUsage({
      inputTokens: -1,
      outputTokens: 1.5,
      cachedInputTokens: Number.NaN,
    })).toEqual({
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
    expect(vendorUsage({
      inputTokens: Number.MAX_SAFE_INTEGER + 1,
      outputTokens: Infinity,
      cachedInputTokens: 0,
    })).toEqual({
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
  });

  it('drops cachedInputTokens when inputTokens is missing or cached exceeds input', () => {
    expect(vendorUsage({ cachedInputTokens: 10 })).toEqual({
      inputTokens: undefined,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
    expect(vendorUsage({ inputTokens: 50, cachedInputTokens: 51 })).toEqual({
      inputTokens: 50,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
    expect(vendorUsage({ inputTokens: 50, cachedInputTokens: 50 })).toEqual({
      inputTokens: 50,
      outputTokens: undefined,
      cachedInputTokens: 50,
    });
  });
});

describe('turnDelta', () => {
  it('computes per-field deltas when both baselines exist and increase', () => {
    expect(turnDelta(
      { inputTokens: 200, outputTokens: 80, cachedInputTokens: 100 },
      { inputTokens: 120, outputTokens: 30, cachedInputTokens: 40 },
    )).toEqual({
      inputTokens: 80,
      outputTokens: 50,
      cachedInputTokens: 60,
    });
  });

  it('returns empty usage if any counter resets below previous value', () => {
    expect(turnDelta(
      { inputTokens: 100, outputTokens: 50, cachedInputTokens: 10 },
      { inputTokens: 120, outputTokens: 20, cachedInputTokens: 5 },
    )).toEqual({});
    expect(turnDelta(
      { inputTokens: 100, outputTokens: 10 },
      { inputTokens: 50, outputTokens: 20 },
    )).toEqual({});
  });

  it('keeps missing baseline fields undefined rather than substituting zero', () => {
    expect(turnDelta(
      { inputTokens: 100, outputTokens: 40, cachedInputTokens: 20 },
      { inputTokens: 60 },
    )).toEqual({
      inputTokens: 40,
      outputTokens: undefined,
      cachedInputTokens: undefined,
    });
  });
});
