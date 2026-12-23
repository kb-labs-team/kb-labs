import { useLocale } from '@kb-labs/studio-hooks';
import { UICard, UIEmptyState, UIIcon, UISkeletonChart } from '@kb-labs/studio-ui-kit';
import { Column } from '@ant-design/plots';
import { usePrometheusMetrics } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';

export function DashboardLatencyPercentilesWidget() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data: metrics, isLoading } = usePrometheusMetrics(sources.observability);
  const msUnit = t('dashboard.common.ms', undefined, 'ms');

  const min = metrics?.latency?.min ?? 0;
  const average = metrics?.latency?.average ?? 0;
  const p50 = metrics?.latency?.p50 ?? 0;
  const p95 = metrics?.latency?.p95 ?? 0;
  const p99 = metrics?.latency?.p99 ?? 0;
  const max = metrics?.latency?.max ?? 0;

  const chartData = [
    { metric: t('dashboard.latency.min', undefined, 'Min'), value: min, color: 'var(--success)' },
    { metric: t('dashboard.latency.avg', undefined, 'Avg'), value: average, color: 'var(--info)' },
    { metric: 'p50', value: p50, color: 'var(--info)' },
    { metric: 'p95', value: p95, color: 'var(--warning)' },
    { metric: 'p99', value: p99, color: 'var(--warning)' },
    { metric: t('dashboard.latency.max', undefined, 'Max'), value: max, color: 'var(--error)' },
  ];

  const config = {
    data: chartData,
    xField: 'metric',
    yField: 'value',
    seriesField: 'metric',
    columnStyle: (datum: any) => {
      return {
        fill: datum.color,
      };
    },
    label: {
      position: 'top' as const,
      formatter: (datum: any) => `${datum.value.toFixed(1)}${msUnit}`,
      style: {
        fontSize: 12,
        fill: 'var(--text-secondary)',
      },
    },
    xAxis: {
      label: {
        style: {
          fontSize: 12,
          fill: 'var(--text-secondary)',
        },
      },
    },
    yAxis: {
      label: {
        formatter: (v: string) => `${v}${msUnit}`,
        style: {
          fontSize: 12,
          fill: 'var(--text-secondary)',
        },
      },
    },
    legend: false,
    height: 280,
  };

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <UIIcon name="grip-vertical" size="sm" color="tertiary" className="drag-handle" style={{ cursor: 'grab' }} />
          <span>{t('dashboard.latency.title', undefined, 'Latency Distribution (ms)')}</span>
        </div>
      }
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: 1, padding: '16px', display: 'flex', flexDirection: 'column' } }}
    >
      {isLoading ? <UISkeletonChart height={280} series={1} bars={6} label={t('dashboard.latency.loading', undefined, 'Loading latency metrics')} /> : null}
      {!isLoading && metrics ? <Column {...config} /> : null}
      {!isLoading && !metrics ? <UIEmptyState description={t('dashboard.latency.empty', undefined, 'No latency metrics available')} /> : null}
    </UICard>
  );
}
