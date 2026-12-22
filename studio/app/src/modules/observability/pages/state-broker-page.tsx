import { useLocale } from '@kb-labs/studio-hooks';
import {
  formatBytes,
  formatDuration,
  UITable,
  UICard,
  UIAlert,
  UISkeleton,
  UIPage,
  UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import { useStateBrokerStats } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { NamespaceStats } from '@kb-labs/studio-data-client';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';

/**
 * State Broker Observability Page
 */
export function StateBrokerPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data, isLoading, error, isError } = useStateBrokerStats(sources.observability);

  if (isError) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('observability.stateBroker.title', undefined, 'State Broker')}
          description={t('observability.stateBroker.description', undefined, 'In-memory cache statistics')}
        />
        <UIAlert
          message={t('observability.stateBroker.loadErrorTitle', undefined, 'Failed to load State Broker stats')}
          description={
            error instanceof Error
              ? error.message
              : t(
                  'observability.stateBroker.loadErrorFallback',
                  undefined,
                  'Unknown error. Make sure the host StateBroker service is running.',
                )
          }
          variant="error"
          showIcon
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

  const hitRatePercent = Math.round((data.hitRate ?? 0) * 100);
  const namespaces = data.namespaces ?? {};
  const namespaceCount = Object.keys(namespaces).length;

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.stateBroker.title', undefined, 'State Broker')}
        description={t('observability.stateBroker.description', undefined, 'In-memory cache statistics')}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <AnalyticsSummaryStrip
          metrics={[
            {
              label: t('observability.stateBroker.hitRate', undefined, 'Hit rate'),
              value: `${hitRatePercent}%`,
              valueColor: hitRatePercent >= 70 ? 'var(--success-text)' : hitRatePercent >= 50 ? undefined : 'var(--error-text)',
            },
            { label: t('observability.stateBroker.entries', undefined, 'Entries'), value: data.totalEntries ?? 0 },
            { label: t('observability.stateBroker.size', undefined, 'Size'), value: formatBytes(data.totalSize ?? 0) },
            {
              label: t('observability.stateBroker.evictions', undefined, 'Evictions'),
              value: data.evictions ?? 0,
              valueColor: (data.evictions ?? 0) > 0 ? 'var(--warning-text)' : undefined,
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
            dataSource={Object.entries(namespaces).map(([name, stats]) => ({
              key: name,
              name,
              ...stats,
            }))}
            columns={[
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
                  <span style={{ fontVariantNumeric: 'tabular-nums' }}>{(entries ?? 0).toLocaleString()}</span>
                ),
              },
              {
                title: t('observability.stateBroker.colHits', undefined, 'Hits'),
                dataIndex: 'hits',
                key: 'hits',
                align: 'right' as const,
                render: (hits?: number) => (
                  <span style={{ color: typeof hits === 'number' ? 'var(--success-text)' : 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
                    {typeof hits === 'number' ? hits.toLocaleString() : '—'}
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
                    {typeof misses === 'number' ? misses.toLocaleString() : '—'}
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
                  const rate = total > 0 ? Math.round((record.hits / total) * 100) : 0;
                  return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{rate}%</span>;
                },
              },
              {
                title: t('observability.stateBroker.colSize', undefined, 'Size'),
                dataIndex: 'size',
                key: 'size',
                align: 'right' as const,
                render: (size?: number) => (
                  <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
                    {formatBytes(size ?? 0)}
                  </span>
                ),
              },
            ]}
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
                      { count: (ns.entries ?? 0).toLocaleString() },
                      '{count} entries',
                    )}
                    {typeof ns.hits === 'number' && typeof ns.misses === 'number'
                      ? t(
                          'observability.stateBroker.mobileHitsMisses',
                          { hits: ns.hits.toLocaleString(), misses: ns.misses.toLocaleString() },
                          ' · {hits} hits · {misses} misses',
                        )
                      : ''}
                  </div>
                </div>
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                  {formatBytes(ns.size ?? 0)}
                </span>
              </div>
            )}
          />
        </UICard>
      </div>
    </UIPage>
  );
}
