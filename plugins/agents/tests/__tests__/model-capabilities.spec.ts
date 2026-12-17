import { describe, expect, it, vi } from 'vitest';

const adapters = vi.hoisted(() => ({
  small: { getProtocolCapabilities: async () => ({ reasoningEfforts: ['low'] }) },
  medium: { getProtocolCapabilities: async () => { throw new Error('Unavailable'); } },
  large: { getProtocolCapabilities: async () => ({ reasoningEfforts: ['high'] }) },
}));
vi.mock('@kb-labs/sdk', () => ({
  useLLM: ({ tier }: { tier: keyof typeof adapters }) => adapters[tier],
}));

import { modelCapabilities, validateEffort } from '../../src/rest/model-capabilities.js';

describe('configured model capabilities', () => {
  // case: S-368.1
  it('keeps other tiers usable when one adapter cannot report capabilities', async () => {
    const capabilities = await modelCapabilities();
    expect(capabilities.effortsByTier).toEqual({
      small: ['default', 'low'], medium: ['default'], large: ['default', 'high'],
    });
    await expect(validateEffort('medium', 'high')).rejects.toThrow(/unavailable/i);
    await expect(validateEffort('large', 'high')).resolves.toBeUndefined();
  });
});
