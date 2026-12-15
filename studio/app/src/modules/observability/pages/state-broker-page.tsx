import {
  UITable,
  UICard,
  UIProgress,
  UIAlert,
  UITag,
  UISkeleton,
} from '@kb-labs/studio-ui-kit';
import { useStateBrokerStats } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { NamespaceStats } from '@kb-labs/studio-data-client';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';

/**
 * Format uptime in milliseconds to human-readable string
 */
function formatUptime(ms: number): string {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  return `${minutes}m`;
}

/**
 * Format bytes to human-readable size
 */
function formatBytes(bytes: number): string {
  if (bytes === 0) {return '0 B';}
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${Math.round(bytes / Math.pow(k, i) * 100) / 100} ${sizes[i]}`;
}

/**
 * State Broker Observability Page
 *
 * Shows real-time statistics from the State Broker daemon:
 * - Cache hit/miss rates
 * - Namespace breakdown
 * - Uptime and entry counts
 */
export function StateBrokerPage() {
  const sources = useDataSources();
  const { data, isLoading, error, isError } = useStateBrokerStats(sources.observability);

  if (isError) {
    return (
      <UIPage>
        <UIPageHeader
          title="State Broker"
          description="In-memory cache statistics"
        />
        <UIAlert
          message="Failed to load State Broker stats"
          description={error instanceof Error ? error.message : 'Unknown error. Make sure the host StateBroker service is running.'}
          variant="error"
          showIcon
          style={{ marginBottom: 24 }}
        />
      </UIPage>
    );
  }

  if (isLoading || !data) {
    return (
      <UIPage>
        <UIPageHeader
          title="State Broker"
          description="In-memory cache statistics"
        />
        <UISkeleton active lines={7} />
      </UIPage>
    );
  }

  const hitRatePercent = Math.round(data.hitRate * 100);
  const missRatePercent = Math.round(data.missRate * 100);

  const namespaceCount = Object.keys(data.namespaces).length;

  return (
    <UIPage width="full">
      <UIPageHeader
        title="State Broker"
        description="In-memory cache statistics - Auto-refresh every 5s"
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 24 }}>
        {/* Headline — the numbers you check first: how big, how full, is it leaking */}
        <AnalyticsSummaryStrip
          metrics={[
            { label: 'Uptime', value: formatUptime(data.uptime) },
            { label: 'Cache Entries', value: data.totalEntries },
            { label: 'Cache Size', value: formatBytes(data.totalSize) },
            { label: 'Evictions', value: data.evictions, valueColor: data.evictions > 0 ? 'var(--warning)' : undefined },
          ]}
        />

        {/* Hit/Miss Rate */}
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <UICard title="Cache Hit Rate" style={{ flex: '1 1 320px' }}>
            <UIProgress
              percent={hitRatePercent}
              status={hitRatePercent >= 70 ? 'success' : hitRatePercent >= 50 ? 'normal' : 'exception'}
              strokeColor={hitRatePercent >= 70 ? 'var(--success)' : hitRatePercent >= 50 ? 'var(--info)' : 'var(--error)'}
            />
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-tertiary)' }}>
              {hitRatePercent >= 70 ? 'Excellent cache performance' :
               hitRatePercent >= 50 ? 'Good cache performance' :
               'Poor cache performance - consider increasing TTL'}
            </div>
          </UICard>
          <UICard title="Cache Miss Rate" style={{ flex: '1 1 320px' }}>
            <UIProgress
              percent={missRatePercent}
              status={missRatePercent <= 30 ? 'success' : missRatePercent <= 50 ? 'normal' : 'exception'}
              strokeColor={missRatePercent <= 30 ? 'var(--success)' : missRatePercent <= 50 ? 'var(--warning)' : 'var(--error)'}
            />
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-tertiary)' }}>
              {missRatePercent <= 30 ? 'Low miss rate - good cache efficiency' :
               missRatePercent <= 50 ? 'Moderate miss rate' :
               'High miss rate - cache not effective'}
            </div>
          </UICard>
        </div>

        {/* Namespaces Table */}
        <UICard
          title="Namespaces Breakdown"
          extra={<UITag color="blue">{namespaceCount} namespace{namespaceCount === 1 ? '' : 's'}</UITag>}
        >
          <UITable<{ key: string; name: string } & NamespaceStats>
            dataSource={Object.entries(data.namespaces).map(([name, stats]) => ({
              key: name,
              name,
              ...stats,
            }))}
            columns={[
              {
                title: 'Namespace',
                dataIndex: 'name',
                key: 'name',
                render: (name: string) => <strong>{name}</strong>,
              },
              {
                title: 'Entries',
                dataIndex: 'entries',
                key: 'entries',
                align: 'right' as const,
              },
              {
                title: 'Hits',
                dataIndex: 'hits',
                key: 'hits',
                align: 'right' as const,
                render: (hits: number) => (
                  <span style={{ color: 'var(--success)' }}>{hits}</span>
                ),
              },
              {
                title: 'Misses',
                dataIndex: 'misses',
                key: 'misses',
                align: 'right' as const,
                render: (misses: number) => (
                  <span style={{ color: 'var(--error)' }}>{misses}</span>
                ),
              },
              {
                title: 'Hit Rate',
                key: 'hitRate',
                align: 'right' as const,
                render: (_: unknown, record: { hits: number; misses: number }) => {
                  const total = record.hits + record.misses;
                  const rate = total > 0 ? (record.hits / total) * 100 : 0;
                  return `${Math.round(rate)}%`;
                },
              },
              {
                title: 'Size',
                dataIndex: 'size',
                key: 'size',
                align: 'right' as const,
                render: (size: number) => formatBytes(size),
              },
            ]}
            pagination={false}
            size="small"
          />
        </UICard>
      </div>
    </UIPage>
  );
}
