import { useLLM } from '@kb-labs/sdk';
import type { ModelCapabilities, ModelSettings } from '../contracts/index.js';

const tiers = ['small', 'medium', 'large'] as const;

export async function effortsForTier(tier: typeof tiers[number]): Promise<ModelSettings['effort'][]> {
  try {
    const llm = useLLM({ tier });
    const capabilities = await llm?.getProtocolCapabilities?.();
    return ['default', ...(capabilities?.reasoningEfforts ?? [])];
  } catch {
    // A failed capability probe must not disable the other configured models.
    return ['default'];
  }
}

export async function validateEffort(tier: typeof tiers[number], effort: ModelSettings['effort']): Promise<void> {
  if (effort !== 'default' && !(await effortsForTier(tier)).includes(effort)) {
    throw new Error(`Reasoning effort "${effort}" is unavailable for tier "${tier}". Choose a supported effort.`);
  }
}

export async function modelCapabilities(): Promise<ModelCapabilities> {
  const [small, medium, large] = await Promise.all(tiers.map(effortsForTier));
  const effortsByTier = { small: small!, medium: medium!, large: large! };
  return {
    tiers: ['auto', ...tiers],
    efforts: [...new Set(Object.values(effortsByTier).flat())],
    effortsByTier,
  };
}
