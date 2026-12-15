import type { ModelSettings } from '../contracts/index.js';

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

export function selectInitialTier(tier: ModelSettings['tier'], task: string): {
  tier: 'small' | 'medium' | 'large'; reason: string;
} {
  if (tier !== 'auto') { return { tier, reason: 'Selected by the user' }; }
  const simple = /^(find|show|explain|where|list|describe|найди|покажи|объясни|где)(?=\s|[,.!?]|$)/iu.test(task.trim()) && task.length < 300;
  return simple
    ? { tier: 'small', reason: 'Automatic routing selected a short discovery task' }
    : { tier: 'medium', reason: 'Automatic routing selected the standard tier' };
}

export function validateTierLimit(tier: 'small' | 'medium' | 'large', maximum: unknown): void {
  if (maximum === undefined) { return; }
  const tiers = ['small', 'medium', 'large'];
  if (typeof maximum !== 'string' || !tiers.includes(maximum) || tiers.indexOf(tier) > tiers.indexOf(maximum)) {
    throw new Error('Selected model tier exceeds the configured maximum tier.');
  }
}
