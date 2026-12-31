import React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UICard,
  UIEmptyState,
  UIIcon,
  UIMetricBand,
  UISkeletonMetricBand,
  UIStatusMark,
  type UIMetricBandItem,
  type UIStatusMarkTone,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useHealthStatus } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import styles from './SystemResourcesWidget.module.css';

function formatBytesParts(bytes: number): { value: string; unit: string } {
  if (bytes === 0) { return { value: '0', unit: 'B' }; }
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return {
    value: parseFloat((bytes / Math.pow(k, i)).toFixed(2)).toString(),
    unit: sizes[i]!,
  };
}

function isFiniteReading(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

function formatUptime(
  seconds: number,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) {
    return t('dashboard.units.uptimeDhm', { days, hours, minutes }, `${days}d ${hours}h ${minutes}m`);
  }
  if (hours > 0) {
    return t('dashboard.units.uptimeHm', { hours, minutes }, `${hours}h ${minutes}m`);
  }
  return t('dashboard.units.uptimeM', { minutes }, `${minutes}m`);
}

function readingTone(value: number | undefined, warning: number, critical: number): UIMetricBandItem['tone'] {
  if (!isFiniteReading(value)) { return 'muted'; }
  if (value >= critical) { return 'error'; }
  if (value >= warning) { return 'warning'; }
  return 'default';
}

function healthTone(status: string): UIStatusMarkTone {
  if (status === 'healthy') { return 'success'; }
  if (status === 'degraded') { return 'warning'; }
  return 'error';
}

function formatCollectionState(
  state: string,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string | null {
  if (state === 'ready' || state === 'ok') { return null; }
  if (state === 'insufficient_data') { return t('dashboard.resources.warmingUp', undefined, 'Warming up'); }
  if (state === 'collecting') { return t('dashboard.resources.collecting', undefined, 'Collecting…'); }
  const normalized = state.replace(/_/g, ' ').trim();
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : null;
}

export function SystemResourcesWidget() {
  const { t } = useLocale();
  const sources = useDataSources();
  const healthQuery = useHealthStatus(sources.system);
  const snapshot = healthQuery.data?.snapshot;
  const resources = snapshot?.snapshot;
  const topOperations = snapshot?.topOperations ?? [];
  const stateLabel = snapshot ? formatCollectionState(snapshot.state ?? 'insufficient_data', t) : null;
  const unavailable = t('dashboard.common.unavailable', undefined, 'Unavailable');

  const metrics: UIMetricBandItem[] = resources && snapshot
    ? [
        {
          key: 'cpu',
          label: t('dashboard.resources.cpuUsage', undefined, 'CPU usage'),
          value: isFiniteReading(resources.cpuPercent) ? resources.cpuPercent.toFixed(1) : unavailable,
          unit: isFiniteReading(resources.cpuPercent) ? '%' : undefined,
          tone: readingTone(resources.cpuPercent, 70, 90),
        },
        {
          key: 'rss',
          label: t('dashboard.resources.rss', undefined, 'RSS'),
          ...(isFiniteReading(resources.rssBytes)
            ? formatBytesParts(resources.rssBytes)
            : { value: unavailable, unit: undefined }),
          tone: isFiniteReading(resources.rssBytes) ? 'default' : 'muted',
        },
        {
          key: 'heap',
          label: t('dashboard.resources.heapUsed', undefined, 'Heap used'),
          ...(isFiniteReading(resources.heapUsedBytes)
            ? formatBytesParts(resources.heapUsedBytes)
            : { value: unavailable, unit: undefined }),
          tone: isFiniteReading(resources.heapUsedBytes) ? 'default' : 'muted',
        },
        {
          key: 'uptime',
          label: t('dashboard.resources.uptime', undefined, 'Uptime'),
          value: isFiniteReading(snapshot.uptimeSec) ? formatUptime(snapshot.uptimeSec, t) : unavailable,
          tone: isFiniteReading(snapshot.uptimeSec) ? 'default' : 'muted',
        },
        {
          key: 'lag',
          label: t('dashboard.resources.eventLoopLag', undefined, 'Event loop lag'),
          value: isFiniteReading(resources.eventLoopLagMs) ? resources.eventLoopLagMs.toFixed(1) : unavailable,
          unit: isFiniteReading(resources.eventLoopLagMs) ? t('dashboard.common.ms', undefined, 'ms') : undefined,
          tone: readingTone(resources.eventLoopLagMs, 100, 200),
        },
        {
          key: 'activeOps',
          label: t('dashboard.resources.activeOperations', undefined, 'Active operations'),
          value: isFiniteReading(resources.activeOperations) ? String(resources.activeOperations) : unavailable,
          tone: isFiniteReading(resources.activeOperations) ? 'default' : 'muted',
        },
      ]
    : [];

  return (
    <UICard
      className={styles.card}
      title={(
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <span className={styles.title}>{t('dashboard.resources.title', undefined, 'Gateway Process Resources')}</span>
            {stateLabel && (
              <UITooltip title={t('dashboard.resources.collectionStateTitle', undefined, 'Resource collection state')}>
                <span className={styles.collectionState}>
                  {stateLabel}
                </span>
              </UITooltip>
            )}
          </div>
          {snapshot && (
            <div className={styles.meta}>
              <span className={styles.instanceId}>{snapshot.instanceId}</span>
              <UIStatusMark tone={healthTone(snapshot.status)} label={t(`dashboard.status.${snapshot.status.toLowerCase()}`, undefined, snapshot.status)} />
            </div>
          )}
        </div>
      )}
    >
      {healthQuery.isLoading ? (
        <UISkeletonMetricBand
          count={3}
          bordered={false}
          label={t('dashboard.resources.loading', undefined, 'Loading system resources…')}
        />
      ) : !snapshot || !resources ? (
        <UIEmptyState
          className={styles.empty}
          compact
          icon={<UIIcon name="cpu" size="base" />}
          description={t('dashboard.resources.empty', undefined, 'Gateway process resource metrics are unavailable')}
        />
      ) : (
        <>
          <UIMetricBand items={metrics} />

          <div className={styles.operationsSection}>
            <h3 className={styles.operationsHeading}>{t('dashboard.resources.topOperations', undefined, 'Top Operations')}</h3>
            {topOperations.length > 0 ? (
              topOperations.map((operation) => (
                <div key={operation.operation} className={styles.operationRow}>
                  <UITooltip title={operation.operation}>
                    <span className={styles.operationName}>
                      {operation.operation.replace(/^http\./, '')}
                    </span>
                  </UITooltip>
                  <span className={styles.operationStat}>
                    {isFiniteReading(operation.count)
                      ? t('dashboard.units.reqCount', { count: operation.count }, `${operation.count} req`)
                      : unavailable}
                  </span>
                  <span className={styles.operationStat}>
                    {isFiniteReading(operation.avgDurationMs)
                      ? t('dashboard.units.avgMs', { value: operation.avgDurationMs.toFixed(1) }, `${operation.avgDurationMs.toFixed(1)} ms avg`)
                      : unavailable}
                  </span>
                </div>
              ))
            ) : (
              <div className={styles.noSamples}>{t('dashboard.resources.noSamples', undefined, 'No operation samples available')}</div>
            )}
          </div>
        </>
      )}
    </UICard>
  );
}
