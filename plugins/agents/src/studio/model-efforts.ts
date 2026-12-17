import type { ModelCapabilities, ModelSettings } from '../contracts/index.js';

export function supportedEfforts(capabilities: ModelCapabilities | undefined, tier: ModelSettings['tier']): ModelSettings['effort'][] {
  if (!capabilities) { return ['default']; }
  if (tier !== 'auto') { return capabilities.effortsByTier[tier] ?? ['default']; }
  const tiers = ['small', 'medium', 'large'] as const;
  const byTier: ModelSettings['effort'][][] = tiers.map(candidate => capabilities.effortsByTier[candidate] ?? ['default']);
  return byTier[0]!.filter(effort => byTier.every(efforts => efforts.includes(effort)));
}
