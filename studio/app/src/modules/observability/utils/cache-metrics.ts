/**
 * @module @kb-labs/studio-app/modules/observability/utils/cache-metrics
 * Shared State Broker cache formatting and health-threshold rules across Metrics and State Broker pages.
 */

export type CacheMetricTone = 'success' | 'default' | 'warning' | 'error';

export function formatInteger(value: number): string {
  return Math.round(value).toLocaleString();
}

export function formatCacheHitRate(hitRate: number): string {
  const clamped = Number.isFinite(hitRate) ? Math.max(0, Math.min(1, hitRate)) : 0;
  return `${(clamped * 100).toFixed(1)}%`;
}

export function formatCacheSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[idx]}`;
}

export function getCacheHitRateTone(hitRate: number): CacheMetricTone {
  const pct = (Number.isFinite(hitRate) ? hitRate : 0) * 100;
  if (pct >= 70) {
    return 'success';
  }
  if (pct >= 40) {
    return 'default';
  }
  if (pct >= 20) {
    return 'warning';
  }
  return 'error';
}

export function getCacheEvictionsTone(evictions: number): CacheMetricTone {
  return evictions > 0 ? 'warning' : 'default';
}

export function cacheToneColor(tone: CacheMetricTone): string | undefined {
  switch (tone) {
    case 'success':
      return 'var(--success-text)';
    case 'warning':
      return 'var(--warning-text)';
    case 'error':
      return 'var(--error-text)';
    default:
      return undefined;
  }
}
