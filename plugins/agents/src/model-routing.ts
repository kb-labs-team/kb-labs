import type { ModelSettings } from './contracts/index.js';

export const DEFAULT_MODEL_SETTINGS: ModelSettings = { tier: 'auto', effort: 'default' };

export function resolveModelSettings(value: { tier?: unknown; effort?: unknown }): ModelSettings {
  const tier = value.tier ?? 'auto';
  const effort = value.effort ?? 'default';
  if (tier !== 'auto' && tier !== 'small' && tier !== 'medium' && tier !== 'large') {
    throw new Error('Unsupported model tier. Choose auto, small, medium or large.');
  }
  if (effort !== 'default' && effort !== 'low' && effort !== 'medium' && effort !== 'high') {
    throw new Error('Unsupported reasoning effort. Choose default, low, medium or high.');
  }
  return { tier, effort };
}

type Tier = Exclude<ModelSettings['tier'], 'auto'>;
const tiers: Tier[] = ['small', 'medium', 'large'];

/** The caller chooses a tier or a ceiling. Prompt text cannot change the route. */
export function selectInitialTier(tier: ModelSettings['tier'], maximum: Tier = 'large'): {
  tier: Tier; reason: string;
} {
  const selected = tier === 'auto' ? (maximum === 'small' ? 'small' : 'medium') : tier;
  if (!tiers.includes(maximum) || tiers.indexOf(selected) > tiers.indexOf(maximum)) {
    throw new Error('Selected model tier exceeds the configured maximum tier.');
  }
  return {
    tier: selected,
    reason: tier !== 'auto' ? 'Selected by the user'
      : maximum === 'small' ? 'Automatic routing limited by the configured maximum'
      : 'Automatic routing selected the standard tier',
  };
}
