import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import { UIBox, UICard, UIRow, UICol, UIIcon } from '@kb-labs/studio-ui-kit';
import { usePrometheusMetrics } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import { KBStatCard } from '@/components/ui';

export function DashboardMetricsWidget() {
  const { t } = useLocale();
  const { formatNumber } = useFormatters();
  const sources = useDataSources();
  const { data: metrics, isLoading } = usePrometheusMetrics(sources.observability);

  const totalRequests = metrics?.requests?.total ?? 0;
  const totalErrors = (metrics?.requests?.clientErrors ?? 0) + (metrics?.requests?.serverErrors ?? 0);
  const errorRate = totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0;
  const avgLatency = metrics?.latency?.average ?? 0;
  const p95 = metrics?.latency?.p95 ?? 0;
  const uptime = metrics?.uptime?.seconds ?? 0;
  const msUnit = t('dashboard.common.ms', undefined, 'ms');

  const formatUptime = (seconds: number): string => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0) {
      return t('dashboard.units.uptimeHm', { hours, minutes }, `${hours}h ${minutes}m`);
    }
    return t('dashboard.units.uptimeM', { minutes }, `${minutes}m`);
  };

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <UIIcon name="grip-vertical" size="sm" color="tertiary" className="drag-handle" style={{ cursor: 'grab' }} />
          <span>{t('dashboard.metrics.title', undefined, 'Performance Metrics')}</span>
        </div>
      }
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: 1, padding: '16px' } }}
      loading={isLoading}
    >
      <UIRow gutter={[16, 16]} style={{ height: '100%' }}>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.metrics.requests', undefined, 'Requests')}
            value={formatNumber(totalRequests)}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.metrics.errorRate', undefined, 'Error Rate')}
            value={`${errorRate.toFixed(1)}%`}
            variant={errorRate > 5 ? 'negative' : errorRate > 1 ? 'warning' : 'positive'}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.metrics.latencyAvg', undefined, 'Latency (avg)')}
            value={`${avgLatency.toFixed(1)}${msUnit}`}
            variant={avgLatency > 500 ? 'negative' : avgLatency > 200 ? 'warning' : 'positive'}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.metrics.latencyP95', undefined, 'Latency (p95/p99)')}
            value={`${p95.toFixed(1)}${msUnit}`}
            variant={p95 > 1000 ? 'negative' : p95 > 500 ? 'warning' : 'positive'}
          />
        </UICol>
      </UIRow>
      <UIBox mt={4}>
        <UIRow gutter={[16, 16]}>
          <UICol span={6}>
            <KBStatCard
              label={t('dashboard.metrics.uptime', undefined, 'Uptime')}
              value={formatUptime(uptime)}
              variant="positive"
            />
          </UICol>
        </UIRow>
      </UIBox>
    </UICard>
  );
}
