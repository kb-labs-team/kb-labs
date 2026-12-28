import { useLocale } from '@kb-labs/studio-hooks';
import { UICard, UIColumnChart, UIEmptyState, UIIcon, UISkeletonChart, useChartColors } from '@kb-labs/studio-ui-kit';
import { usePrometheusMetrics } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';

interface LatencyDatum {
  metric: string;
  value: number;
}

export function DashboardLatencyPercentilesWidget() {
  const { t } = useLocale();
  const sources = useDataSources();
  const palette = useChartColors();
  const { data: metrics, isLoading } = usePrometheusMetrics(sources.observability);
  const msUnit = t('dashboard.common.ms', undefined, 'ms');

  const min = metrics?.latency?.min ?? 0;
  const average = metrics?.latency?.average ?? 0;
  const p50 = metrics?.latency?.p50 ?? 0;
  const p95 = metrics?.latency?.p95 ?? 0;
  const p99 = metrics?.latency?.p99 ?? 0;
  const max = metrics?.latency?.max ?? 0;

  const chartData: LatencyDatum[] = [
    { metric: t('dashboard.latency.min', undefined, 'Min'), value: min },
    { metric: t('dashboard.latency.avg', undefined, 'Avg'), value: average },
    { metric: 'p50', value: p50 },
    { metric: 'p95', value: p95 },
    { metric: 'p99', value: p99 },
    { metric: t('dashboard.latency.max', undefined, 'Max'), value: max },
  ];

  const seriesColors = [
    palette.getColor(1),
    palette.getColor(0),
    palette.getColor(0),
    palette.getColor(2),
    palette.getColor(2),
    palette.getColor(3),
  ];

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
      {!isLoading && metrics ? (
        <UIColumnChart
          data={chartData}
          xField="metric"
          yField="value"
          colorField="metric"
          colors={seriesColors}
          label={{
            position: 'top',
            text: (datum: LatencyDatum) => `${datum.value.toFixed(1)}${msUnit}`,
            style: { fontSize: 12 },
          }}
          axis={{
            x: { labelFontSize: 12 },
            y: {
              labelFontSize: 12,
              labelFormatter: (v: string) => `${v}${msUnit}`,
            },
          }}
          legend={false}
          height={280}
        />
      ) : null}
      {!isLoading && !metrics ? <UIEmptyState description={t('dashboard.latency.empty', undefined, 'No latency metrics available')} /> : null}
    </UICard>
  );
}
