import { useLocale } from '@kb-labs/studio-hooks';
import {
  formatDuration,
  UIButton,
  UICard,
  UIErrorState,
  UIIcon,
  UIMetricStrip,
  UIPage,
  UIPageHeader,
  UISkeletonDashboard,
  UITable,
} from '@kb-labs/studio-ui-kit';
import { useStateBrokerStats } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { NamespaceStats } from '@kb-labs/studio-data-client';
import styles from './state-broker-page.module.css';
import {
  cacheToneColor,
  formatCacheHitRate,
  formatCacheSize,
  formatInteger,
  getCacheEvictionsTone,
  getCacheHitRateTone,
} from '../utils/cache-metrics';

function formatUpdatedTime(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * State Broker Observability Page — shares cache formatters & thresholds with Metrics (S-378.1 / S-378.7).
 */
export function StateBrokerPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data, dataUpdatedAt, isLoading, isFetching, error, isError, refetch } = useStateBrokerStats(sources.observability);

  const headerActions = (
    <div className={styles.headerActions}>
      {dataUpdatedAt > 0 && !isLoading ? (
        <span className={styles.updatedAt}>
          {t('observability.stateBroker.updatedAt', { time: formatUpdatedTime(dataUpdatedAt) }, 'Updated {time}')}
        </span>
      ) : null}
      <UIButton
        variant="default"
        size="small"
        icon={<UIIcon name="refresh" size="xs" />}
        loading={isFetching}
        onClick={() => void refetch()}
      >
        {t('observability.stateBroker.refresh', undefined, 'Refresh')}
      </UIButton>
    </div>
  );

  if (isError) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('observability.stateBroker.title', undefined, 'State Broker')}
          description={t('observability.stateBroker.description', undefined, 'In-memory cache statistics')}
          actions={headerActions}
        />
        <UIErrorState
          layout="panel"
          title={t('observability.stateBroker.loadErrorTitle', undefined, 'Failed to load State Broker stats')}
          description={
            error instanceof Error && !/failed to (load|fetch) state broker stats/i.test(error.message)
              ? error.message
              : t(
                  'observability.stateBroker.loadErrorFallback',
                  undefined,
                  'Make sure the host State Broker service is running and try again.',
                )
          }
          showRetry
          retryText={t('observability.stateBroker.retry', undefined, 'Retry')}
          onRetry={() => void refetch()}
        />
      </UIPage>
    );
  }

  if (isLoading || !data) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('observability.stateBroker.title', undefined, 'State Broker')}
          description={t('observability.stateBroker.description', undefined, 'In-memory cache statistics')}
        />
        <UISkeletonDashboard
          metrics={5}
          chart={false}
          tableRows={5}
          label={t('observability.stateBroker.loading', undefined, 'Loading State Broker stats…')}
        />
      </UIPage>
    );
  }

  const hitRate = Number.isFinite(data.hitRate) ? Math.max(0, Math.min(1, data.hitRate)) : 0;
  const missRate = Number.isFinite(data.missRate)
    ? Math.max(0, Math.min(1, data.missRate))
    : Math.max(0, 1 - hitRate);
  const hitRateTone = getCacheHitRateTone(hitRate);
  const evictions = data.evictions ?? 0;
  const evictionsTone = getCacheEvictionsTone(evictions);
  const totalEntries = data.totalEntries ?? 0;
  const totalSize = data.totalSize ?? 0;
  const hasRatioData = hitRate > 0 || missRate > 0;
  const hitPct = Math.round(hitRate * 1000) / 10;

  const namespaces = data.namespaces ?? {};
  const namespaceRows = Object.entries(namespaces).map(([name, stats]) => ({
    key: name,
    name,
    ...stats,
  }));
  const namespaceCount = namespaceRows.length;
  const hasNamespaceHitMetrics = namespaceRows.some(
    (ns) => typeof ns.hits === 'number' || typeof ns.misses === 'number',
  );

  const columns = [
    {
      title: t('observability.stateBroker.colNamespace', undefined, 'Namespace'),
      dataIndex: 'name',
      key: 'name',
      render: (name: string) => (
        <span className={styles.nsName}>{name}</span>
      ),
    },
    {
      title: t('observability.stateBroker.colEntries', undefined, 'Entries'),
      dataIndex: 'entries',
      key: 'entries',
      align: 'right' as const,
      render: (entries?: number) => (
        <span className={styles.tabular}>{formatInteger(entries ?? 0)}</span>
      ),
    },
    ...(hasNamespaceHitMetrics
      ? [
          {
            title: t('observability.stateBroker.colHits', undefined, 'Hits'),
            dataIndex: 'hits',
            key: 'hits',
            align: 'right' as const,
            render: (hits?: number) => (
              <span className={styles.tabular} style={{ color: typeof hits === 'number' ? 'var(--success-text)' : 'var(--text-tertiary)' }}>
                {typeof hits === 'number' ? formatInteger(hits) : '—'}
              </span>
            ),
          },
          {
            title: t('observability.stateBroker.colMisses', undefined, 'Misses'),
            dataIndex: 'misses',
            key: 'misses',
            align: 'right' as const,
            render: (misses?: number) => (
              <span className={styles.tabular} style={{ color: typeof misses === 'number' && misses > 0 ? 'var(--error-text)' : 'var(--text-tertiary)' }}>
                {typeof misses === 'number' ? formatInteger(misses) : '—'}
              </span>
            ),
          },
          {
            title: t('observability.stateBroker.colHitRate', undefined, 'Hit rate'),
            key: 'hitRate',
            align: 'right' as const,
            render: (_: unknown, record: { hits?: number; misses?: number }) => {
              if (typeof record.hits !== 'number' || typeof record.misses !== 'number') {
                return <span className={styles.mutedTabular}>—</span>;
              }
              const total = record.hits + record.misses;
              const rate = total > 0 ? record.hits / total : 0;
              return <span className={styles.tabular}>{formatCacheHitRate(rate)}</span>;
            },
          },
        ]
      : []),
    {
      title: t('observability.stateBroker.colAvgSize', undefined, 'Avg entry'),
      key: 'avgSize',
      align: 'right' as const,
      render: (_: unknown, record: { entries?: number; size?: number }) => {
        const count = record.entries ?? 0;
        const size = record.size ?? 0;
        if (count <= 0) {
          return <span className={styles.mutedTabular}>—</span>;
        }
        return <span className={styles.secondaryTabular}>{formatCacheSize(size / count)}</span>;
      },
    },
    {
      title: t('observability.stateBroker.colShare', undefined, 'Share'),
      key: 'share',
      align: 'right' as const,
      width: 170,
      render: (_: unknown, record: { size?: number }) => {
        if (totalSize <= 0) {
          return <span className={styles.mutedTabular}>—</span>;
        }
        const pct = Math.max(0, Math.min(100, Math.round(((record.size ?? 0) / totalSize) * 100)));
        return (
          <div className={styles.shareCell}>
            <div className={styles.shareTrack} aria-hidden="true">
              <div className={styles.shareFill} style={{ width: `${pct}%` }} />
            </div>
            <span className={styles.sharePct}>{`${pct}%`}</span>
          </div>
        );
      },
    },
    {
      title: t('observability.stateBroker.colSize', undefined, 'Size'),
      dataIndex: 'size',
      key: 'size',
      align: 'right' as const,
      render: (size?: number) => (
        <span className={styles.secondaryTabular}>
          {formatCacheSize(size ?? 0)}
        </span>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.stateBroker.title', undefined, 'State Broker')}
        description={t('observability.stateBroker.description', undefined, 'In-memory cache statistics')}
        actions={headerActions}
      />

      <div className={styles.stack}>
        <UIMetricStrip
          metrics={[
            {
              key: 'hitRate',
              label: t('observability.stateBroker.hitRate', undefined, 'Hit rate'),
              value: formatCacheHitRate(hitRate),
              valueColor: cacheToneColor(hitRateTone),
              sublabel: t(
                'observability.stateBroker.missRateSublabel',
                { rate: formatCacheHitRate(missRate) },
                'Misses: {rate}',
              ),
            },
            {
              key: 'entries',
              label: t('observability.stateBroker.entries', undefined, 'Entries'),
              value: formatInteger(totalEntries),
              sublabel: totalEntries > 0
                ? t(
                    'observability.stateBroker.avgEntrySublabel',
                    { size: formatCacheSize(totalSize / totalEntries) },
                    '~{size} / entry',
                  )
                : undefined,
            },
            {
              key: 'size',
              label: t('observability.stateBroker.size', undefined, 'Size'),
              value: formatCacheSize(totalSize),
            },
            {
              key: 'evictions',
              label: t('observability.stateBroker.evictions', undefined, 'Evictions'),
              value: formatInteger(evictions),
              valueColor: cacheToneColor(evictionsTone),
              sublabel: evictions > 0
                ? t('observability.stateBroker.evictionsSublabel', undefined, 'TTL / capacity')
                : undefined,
            },
            {
              key: 'uptime',
              label: t('observability.stateBroker.uptime', undefined, 'Uptime'),
              value: formatDuration(data.uptime ?? 0),
            },
          ]}
        />

        {hasRatioData && (
          <div className={styles.ratioBarWrap} aria-label={t('observability.stateBroker.hitMissRatio', undefined, 'Hit vs miss ratio')}>
            <div className={styles.ratioLegend}>
              <span className={styles.ratioLegendItem}>
                <span className={styles.ratioDotHit} aria-hidden="true" />
                {t('observability.stateBroker.hitRate', undefined, 'Hit rate')}
                <strong className={styles.ratioValue}>{formatCacheHitRate(hitRate)}</strong>
              </span>
              <span className={styles.ratioLegendItem}>
                <span className={styles.ratioDotMiss} aria-hidden="true" />
                {t('observability.stateBroker.missesLabel', undefined, 'Misses')}
                <strong className={styles.ratioValue}>{formatCacheHitRate(missRate)}</strong>
              </span>
            </div>
            <div className={styles.ratioTrack}>
              <div
                className={styles.ratioFillHit}
                style={{ width: `${hitPct}%`, backgroundColor: cacheToneColor(hitRateTone) ?? 'var(--text-primary)' }}
              />
            </div>
          </div>
        )}

        <div>
          <UICard
            title={t('observability.stateBroker.namespaces', undefined, 'Namespaces')}
            extra={
              <span className={styles.extraCount}>
                {t(
                  'observability.stateBroker.namespaceCount',
                  { count: namespaceCount },
                  '{count, plural, one {# namespace} other {# namespaces}}',
                )}
              </span>
            }
            styles={{ body: { padding: 0 } }}
          >
            <UITable<{ key: string; name: string } & Partial<NamespaceStats>>
              rowKey="key"
              dataSource={namespaceRows}
              columns={columns}
              pagination={false}
              size="small"
              scroll={{ x: 'max-content' }}
              mobileCardRender={(ns) => (
                <div className={styles.mobileRow}>
                  <div className={styles.mobileBody}>
                    <div className={styles.nsName}>{ns.name}</div>
                    <div className={styles.mobileMeta}>
                      {t(
                        'observability.stateBroker.mobileEntries',
                        { count: formatInteger(ns.entries ?? 0) },
                        '{count} entries',
                      )}
                      {typeof ns.hits === 'number' && typeof ns.misses === 'number'
                        ? t(
                            'observability.stateBroker.mobileHitsMisses',
                            { hits: formatInteger(ns.hits), misses: formatInteger(ns.misses) },
                            ' · {hits} hits · {misses} misses',
                          )
                        : ''}
                    </div>
                  </div>
                  <span className={styles.mobileSize}>
                    {formatCacheSize(ns.size ?? 0)}
                  </span>
                </div>
              )}
            />
          </UICard>
          {!hasNamespaceHitMetrics && namespaceCount > 0 && (
            <div className={styles.captionNote}>
              <UIIcon name="info" size="xs" />
              <span>
                {t(
                  'observability.stateBroker.namespaceHitMetricsUnavailable',
                  undefined,
                  'Per-namespace hit/miss counters are not reported in this runtime mode.',
                )}
              </span>
            </div>
          )}
        </div>
      </div>
    </UIPage>
  );
}
