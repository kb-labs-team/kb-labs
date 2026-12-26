import { useLocale } from '@kb-labs/studio-hooks';
import {
  formatDuration,
  UIButton,
  UICard,
  UIErrorState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UITable,
} from '@kb-labs/studio-ui-kit';
import { useStateBrokerStats } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { NamespaceStats } from '@kb-labs/studio-data-client';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';
import {
  cacheToneColor,
  formatCacheHitRate,
  formatCacheSize,
  formatInteger,
  getCacheEvictionsTone,
  getCacheHitRateTone,
} from '../utils/cache-metrics';

/**
 * State Broker Observability Page — shares cache formatters & thresholds with Metrics (S-378.1 / S-378.7).
 */
export function StateBrokerPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data, isLoading, isFetching, error, isError, refetch } = useStateBrokerStats(sources.observability);

  const headerActions = (
    <UIButton
      variant="text"
      size="small"
      icon={<UIIcon name="ReloadOutlined" />}
      loading={isFetching}
      onClick={() => void refetch()}
    >
      {t('observability.stateBroker.refresh', undefined, 'Refresh')}
    </UIButton>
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
        <UISkeleton active lines={7} />
      </UIPage>
    );
  }

  const hitRate = data.hitRate ?? 0;
  const hitRateTone = getCacheHitRateTone(hitRate);
  const evictions = data.evictions ?? 0;
  const evictionsTone = getCacheEvictionsTone(evictions);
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
        <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{name}</span>
      ),
    },
    {
      title: t('observability.stateBroker.colEntries', undefined, 'Entries'),
      dataIndex: 'entries',
      key: 'entries',
      align: 'right' as const,
      render: (entries?: number) => (
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatInteger(entries ?? 0)}</span>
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
              <span style={{ color: typeof hits === 'number' ? 'var(--success-text)' : 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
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
              <span style={{ color: typeof misses === 'number' && misses > 0 ? 'var(--error-text)' : 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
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
                return <span style={{ color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>—</span>;
              }
              const total = record.hits + record.misses;
              const rate = total > 0 ? record.hits / total : 0;
              return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatCacheHitRate(rate)}</span>;
            },
          },
        ]
      : []),
    {
      title: t('observability.stateBroker.colSize', undefined, 'Size'),
      dataIndex: 'size',
      key: 'size',
      align: 'right' as const,
      render: (size?: number) => (
        <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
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

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <AnalyticsSummaryStrip
          metrics={[
            {
              label: t('observability.stateBroker.hitRate', undefined, 'Hit rate'),
              value: formatCacheHitRate(hitRate),
              valueColor: cacheToneColor(hitRateTone),
            },
            { label: t('observability.stateBroker.entries', undefined, 'Entries'), value: formatInteger(data.totalEntries ?? 0) },
            { label: t('observability.stateBroker.size', undefined, 'Size'), value: formatCacheSize(data.totalSize ?? 0) },
            {
              label: t('observability.stateBroker.evictions', undefined, 'Evictions'),
              value: formatInteger(evictions),
              valueColor: cacheToneColor(evictionsTone),
            },
            { label: t('observability.stateBroker.uptime', undefined, 'Uptime'), value: formatDuration(data.uptime ?? 0) },
          ]}
        />

        <UICard
          title={t('observability.stateBroker.namespaces', undefined, 'Namespaces')}
          extra={
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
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
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{ns.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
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
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                  {formatCacheSize(ns.size ?? 0)}
                </span>
              </div>
            )}
          />
          {!hasNamespaceHitMetrics && namespaceCount > 0 && (
            <div style={{ padding: '10px 16px', borderTop: '1px solid var(--border-primary)', fontSize: 12, color: 'var(--text-tertiary)' }}>
              {t(
                'observability.stateBroker.namespaceHitMetricsUnavailable',
                undefined,
                'Per-namespace hit/miss counters are not reported in this runtime mode.',
              )}
            </div>
          )}
        </UICard>
      </div>
    </UIPage>
  );
}
