import { describe, expect, it } from 'vitest';
import { supportedEfforts } from '../../src/studio/model-efforts';
import type { ModelCapabilities } from '../../src/contracts/index.js';

const capabilities: ModelCapabilities = {
  tiers: ['auto', 'small', 'medium', 'large'],
  efforts: ['default', 'low', 'high'],
  effortsByTier: { small: ['default', 'low'], medium: ['default'], large: ['default', 'high'] },
};

describe('Studio reasoning options', () => {
  // case: S-368.1
  it('uses the selected tier and defaults unavailable or unreported tiers safely', () => {
    expect(supportedEfforts(capabilities, 'small')).toEqual(['default', 'low']);
    expect(supportedEfforts(capabilities, 'large')).toEqual(['default', 'high']);
    expect(supportedEfforts(capabilities, 'medium')).toEqual(['default']);
    expect(supportedEfforts({ ...capabilities, effortsByTier: { small: ['default', 'low'] } }, 'large')).toEqual(['default']);
    expect(supportedEfforts(capabilities, 'auto')).toEqual(['default']);
    expect(supportedEfforts(undefined, 'small')).toEqual(['default']);
  });
});
