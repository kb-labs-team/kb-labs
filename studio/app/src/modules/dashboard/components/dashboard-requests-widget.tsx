import { useLocale } from '@kb-labs/studio-hooks';
import { UIBox, UICard, UIIcon, UILineChart, UIText } from '@kb-labs/studio-ui-kit';
import { useHealthStatus } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';

export function DashboardRequestsWidget() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data: health, isLoading: loading } = useHealthStatus(sources.system);

  const chartData = (health?.snapshot?.topOperations ?? [])
    .slice(0, 10)
    .map((item) => ({
      route: item.operation.replace(/^http\./, ''),
      requests: item.count ?? 0,
    }));

  const config = {
    data: chartData,
    xField: 'route',
    yField: 'requests',
    smooth: true,
    height: 250,
    autoFit: true,
    point: {
      size: 5,
      shape: 'circle',
    },
    tooltip: {
      showCrosshairs: true,
      shared: true,
    },
    animation: {
      appear: {
        animation: 'path-in',
        duration: 1000,
      },
    },
  };

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <UIIcon name="grip-vertical" size="sm" color="tertiary" className="drag-handle" style={{ cursor: 'grab' }} />
          <span>{t('dashboard.topOperations.title', undefined, 'Top Operations')}</span>
        </div>
      }
      style={{ height: '100%' }}
      loading={loading}
    >
      {chartData.length > 0 ? (
        <UILineChart {...config} />
      ) : (
        <UIBox p={10} style={{ textAlign: 'center' }}>
          <UIText color="tertiary">
            {t('dashboard.topOperations.empty', undefined, 'No operation data available')}
          </UIText>
        </UIBox>
      )}
    </UICard>
  );
}
