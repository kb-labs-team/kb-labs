import React, { useState, useEffect } from 'react';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { UIBadge, UICard } from '@kb-labs/studio-ui-kit';
import { useDataSources } from '../../../providers/data-sources-provider';
import { usePrometheusMetrics } from '@kb-labs/studio-data-client';
import './PlatformPulse.css';

interface HistoryPoint {
  timestamp: number;
  requests: number;
}

function formatUptime(
  seconds: number | undefined,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  if (!seconds) { return t('dashboard.units.uptimeM', { minutes: 0 }, '0m'); }
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) { return t('dashboard.units.uptimeDh', { days, hours }, `${days}d ${hours}h`); }
  if (hours > 0) { return t('dashboard.units.uptimeHm', { hours, minutes }, `${hours}h ${minutes}m`); }
  return t('dashboard.units.uptimeM', { minutes }, `${minutes}m`);
}

export function PlatformPulse() {
  const { t } = useLocale();
  const { formatNumber } = useFormatters();
  const sources = useDataSources();
  const metrics = usePrometheusMetrics(sources.observability);

  const [history, setHistory] = useState<HistoryPoint[]>([]);

  useEffect(() => {
    if (!metrics.data) {return;}
    setHistory(prev => [...prev, {
      timestamp: Date.now(),
      requests: metrics.data.requests?.total ?? 0,
    }].slice(-10));
  }, [metrics.data]);

  const totalRequests = metrics.data?.requests?.total ?? 0;
  const successRequests = metrics.data?.requests?.success ?? 0;
  const uptime = totalRequests > 0 ? (successRequests / totalRequests) * 100 : 100;
  const runtimeSeconds = metrics.data?.uptime?.seconds ?? 0;

  const status = uptime >= 99 ? 'healthy' : uptime >= 95 ? 'degraded' : 'critical';
  const statusLabel = status === 'healthy'
    ? t('dashboard.pulse.healthy', undefined, 'Platform healthy')
    : status === 'degraded'
      ? t('dashboard.pulse.degraded', undefined, 'Platform degraded')
      : t('dashboard.pulse.critical', undefined, 'Platform critical');

  // Trend vs the oldest sample we're still holding
  const trendDelta = history.length > 1
    ? totalRequests - (history[0]?.requests ?? totalRequests)
    : 0;

  return (
    <UICard loading={metrics.isLoading}>
      <div className="platform-pulse">
        <div className="platform-pulse__status">
          <UIBadge variant={status === 'healthy' ? 'success' : status === 'degraded' ? 'warning' : 'error'}>{statusLabel}</UIBadge>
        </div>

        <span className="platform-pulse__divider" />

        <div className="platform-pulse__metric">
          <span className="platform-pulse__value">{uptime.toFixed(2)}%</span>
          <span className="platform-pulse__label">{t('dashboard.pulse.uptime', undefined, 'uptime')}</span>
        </div>

        <div className="platform-pulse__metric">
          <span className="platform-pulse__value">{formatNumber(totalRequests)}</span>
          <span className="platform-pulse__label">{t('dashboard.pulse.requests', undefined, 'requests')}</span>
          {trendDelta > 0 && (
            <span className="platform-pulse__trend">+{formatNumber(trendDelta)}</span>
          )}
        </div>

        <div className="platform-pulse__metric">
          <span className="platform-pulse__value">{formatUptime(runtimeSeconds, t)}</span>
          <span className="platform-pulse__label">{t('dashboard.pulse.runtime', undefined, 'runtime')}</span>
        </div>

        <div className="platform-pulse__live">
          <UIBadge variant="info">{t('dashboard.pulse.live', undefined, 'LIVE')}</UIBadge>
        </div>
      </div>
    </UICard>
  );
}
