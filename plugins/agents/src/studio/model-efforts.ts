import type { ModelCapabilities, ModelSettings } from '../contracts/index.js';

export function supportedEfforts(capabilities: ModelCapabilities | undefined, tier: ModelSettings['tier']): ModelSettings['effort'][] {
  if (!capabilities) { return ['default']; }
  if (tier !== 'auto') { return capabilities.effortsByTier[tier] ?? ['default']; }
  const tiers = ['small', 'medium', 'large'] as const;
  const byTier: ModelSettings['effort'][][] = tiers.map(candidate => capabilities.effortsByTier[candidate] ?? ['default']);
  return byTier[0]!.filter(effort => byTier.every(efforts => efforts.includes(effort)));
}

type EffortTranslateFn = (
  key: string,
  params?: Record<string, string | number>,
  fallback?: string,
) => string;

export function formatExternalEffortLabel(
  level: string,
  t: EffortTranslateFn,
  options?: { compact?: boolean },
): string {
  const compact = options?.compact === true;
  switch (level.toLowerCase()) {
    case 'none':
      return t('settings.effortNone', undefined, 'None');
    case 'minimal':
      return t('settings.effortMinimal', undefined, 'Minimal');
    case 'low':
      return compact
        ? t('model.effortLow', undefined, 'Low')
        : t('settings.effortLow', undefined, 'Low');
    case 'medium':
      return compact
        ? t('model.effortMedium', undefined, 'Medium')
        : t('settings.effortMedium', undefined, 'Medium');
    case 'high':
      return compact
        ? t('model.effortHigh', undefined, 'High')
        : t('settings.effortHigh', undefined, 'High');
    case 'xhigh':
      return t('settings.effortXhigh', undefined, 'Extra high');
    case 'max':
      return t('settings.effortMax', undefined, 'Max');
    case 'ultra':
      return t('settings.effortUltra', undefined, 'Ultra');
    case 'persistent':
      return t('settings.effortPersistent', undefined, 'Persistent');
    default:
      return level.length > 0 ? level[0]!.toUpperCase() + level.slice(1) : level;
  }
}
