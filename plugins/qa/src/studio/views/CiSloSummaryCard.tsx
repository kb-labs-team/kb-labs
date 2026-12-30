import * as React from 'react';
import {
  UIAlert,
  UICard,
  UIStatusMark,
  UITag,
  UITimestamp,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  CiSloMetric,
  CiSloSnapshotSummary,
  CiSloStatus,
} from '../../contracts/index.js';
import styles from './CiSloSummaryCard.module.css';

export interface CiSloSummaryCardProps {
  slo: CiSloSnapshotSummary;
}

function statusTone(status: CiSloStatus): 'success' | 'warning' | 'error' | 'default' {
  switch (status) {
    case 'GREEN':
      return 'success';
    case 'WARN':
      return 'warning';
    case 'BREACH':
      return 'error';
    default:
      return 'default';
  }
}

function statusTagVariant(status: CiSloStatus): 'success' | 'warning' | 'error' | 'default' {
  switch (status) {
    case 'GREEN':
      return 'success';
    case 'WARN':
      return 'warning';
    case 'BREACH':
      return 'error';
    default:
      return 'default';
  }
}

function valueClassName(status: CiSloStatus): string {
  switch (status) {
    case 'GREEN':
      return `${styles.tileValue} ${styles.valueSuccess}`;
    case 'WARN':
      return `${styles.tileValue} ${styles.valueWarning}`;
    case 'BREACH':
      return `${styles.tileValue} ${styles.valueError}`;
    default:
      return `${styles.tileValue} ${styles.valueMuted}`;
  }
}

function formatMetricValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  if (unit === 'pct') {
    return `${value}%`;
  }
  if (unit === 'gb') {
    return `${value} GB`;
  }
  if (unit === 'mb') {
    return `${value} MB`;
  }
  if (unit === 'min') {
    return `${value} min`;
  }
  return String(value);
}

const CACHE_CAP_GB = 10;

export function CiSloSummaryCard({ slo }: CiSloSummaryCardProps) {
  const { t } = usePluginI18n('@kb-labs/qa');

  const ciMetrics = React.useMemo(
    () => slo.metrics.filter((m) => m.group === 'ci'),
    [slo.metrics],
  );
  const resourceMetrics = React.useMemo(
    () => slo.metrics.filter((m) => m.group === 'resources'),
    [slo.metrics],
  );
  const cardMetrics = React.useMemo(
    () => [...ciMetrics, ...resourceMetrics],
    [ciMetrics, resourceMetrics],
  );
  const cardOverallStatus: CiSloStatus = React.useMemo(() => {
    if (cardMetrics.some((m) => m.status === 'BREACH')) {
      return 'BREACH';
    }
    if (cardMetrics.some((m) => m.status === 'WARN')) {
      return 'WARN';
    }
    if (cardMetrics.some((m) => m.status === 'GREEN')) {
      return 'GREEN';
    }
    return 'NO_DATA';
  }, [cardMetrics]);
  const cardBreachAlerts = React.useMemo(() => {
    const allowedIds = new Set(cardMetrics.map((m) => m.id));
    return slo.consecutiveBreachAlerts.filter((id) => allowedIds.has(id));
  }, [cardMetrics, slo.consecutiveBreachAlerts]);

  if (ciMetrics.length === 0 && resourceMetrics.length === 0 && !slo.cacheUsage) {
    return null;
  }

  const statusLabel = (status: CiSloStatus): string => {
    switch (status) {
      case 'GREEN':
        return t('ciSlo.status.GREEN', undefined, 'Healthy');
      case 'WARN':
        return t('ciSlo.status.WARN', undefined, 'Warning');
      case 'BREACH':
        return t('ciSlo.status.BREACH', undefined, 'Breach');
      default:
        return t('ciSlo.status.NO_DATA', undefined, 'No data');
    }
  };

  const renderMetricTile = (metric: CiSloMetric) => {
    const label = t(`ciSlo.metric.${metric.id}`, undefined, metric.label);
    const isCacheMetric = metric.id === 'cache_usage_gb';
    const valueText =
      isCacheMetric && metric.value !== null
        ? `${metric.value} / ${CACHE_CAP_GB} GB`
        : formatMetricValue(metric.value, metric.unit);

    return (
      <div key={metric.id} className={styles.tile}>
        <div className={styles.tileTop}>
          <span className={valueClassName(metric.status)}>{valueText}</span>
          <UIStatusMark tone={statusTone(metric.status)} muted={metric.status === 'NO_DATA'} />
        </div>
        <span className={styles.tileLabel}>{label}</span>
        <span className={styles.tileTarget}>
          {t(
            'ciSlo.targetHint',
            {
              target: formatMetricValue(metric.target, metric.unit),
              breach: formatMetricValue(metric.breach, metric.unit),
            },
            'Target {target} · breach {breach}',
          )}
        </span>
      </div>
    );
  };

  return (
    <UICard
      title={t('ciSlo.title', undefined, 'CI & Resource SLOs')}
      subtitle={t(
        'ciSlo.subtitle',
        { days: slo.windowDays },
        '{days}-day rolling window',
      )}
      extra={
        <div className={styles.headerMeta}>
          <UITag variant={statusTagVariant(cardOverallStatus)}>
            {statusLabel(cardOverallStatus)}
          </UITag>
          <span className={styles.metaDot} aria-hidden="true">·</span>
          <UITimestamp value={slo.generatedAt} mode="relative" />
        </div>
      }
    >
      <div className={styles.stack}>
        {cardBreachAlerts.length > 0 && (
          <UIAlert
            variant="error"
            showIcon
            title={t(
              'ciSlo.alert.title',
              { count: cardBreachAlerts.length },
              '{count, plural, one {# metric breached consecutively} other {# metrics breached consecutively}}',
            )}
            message={t(
              'ciSlo.alert.description',
              {
                metrics: cardBreachAlerts
                  .map((id) => {
                    const fallback = cardMetrics.find((m) => m.id === id)?.label ?? id;
                    return t(`ciSlo.metric.${id}`, undefined, fallback);
                  })
                  .join(', '),
              },
              'Sustained breach across 2+ consecutive snapshots: {metrics}',
            )}
          />
        )}

        {ciMetrics.length > 0 && (
          <div className={styles.groupSection}>
            <span className={styles.groupLabel}>
              {t('ciSlo.group.ci', undefined, 'CI speed & reliability')}
            </span>
            <div className={styles.grid}>
              {ciMetrics.map(renderMetricTile)}
            </div>
          </div>
        )}

        {(resourceMetrics.length > 0 || slo.cacheUsage) && (
          <div className={styles.groupSection}>
            <span className={styles.groupLabel}>
              {t('ciSlo.group.resources', undefined, 'Resources & quotas')}
            </span>
            <div className={styles.grid}>
              {slo.cacheUsage && !resourceMetrics.some((m) => m.id === 'cache_usage_gb') && (
                <div key="cache_usage_summary" className={styles.tile}>
                  <div className={styles.tileTop}>
                    <span className={styles.tileValue}>
                      {`${slo.cacheUsage.gb} / ${CACHE_CAP_GB} GB`}
                    </span>
                  </div>
                  <span className={styles.tileLabel}>
                    {t('ciSlo.metric.cache_usage_gb', undefined, 'GitHub Actions cache usage (10 GB cap)')}
                  </span>
                  <span className={styles.tileTarget}>
                    {t(
                      'ciSlo.cacheEntries',
                      { count: slo.cacheUsage.count },
                      '{count} cache entries',
                    )}
                  </span>
                </div>
              )}
              {resourceMetrics.map(renderMetricTile)}
            </div>
          </div>
        )}
      </div>
    </UICard>
  );
}
