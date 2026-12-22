import { useLocale } from '@kb-labs/studio-hooks';
import { UICard, UIBadge, UIRow, UICol, UIIcon } from '@kb-labs/studio-ui-kit';
import { useRegistryV2 } from '../../../providers/registry-v2-provider';
import { KBStatCard } from '@/components/ui';

export function DashboardKpisWidget() {
  const { t } = useLocale();
  const { registry } = useRegistryV2();
  const health = null as { pluginsMounted: number; pluginsFailed: number; ready: boolean; redisHealthy: boolean; redisEnabled: boolean } | null; // TODO: health status via separate endpoint

  const totalPlugins = registry.plugins?.length ?? 0;
  const pluginsMounted = health?.pluginsMounted ?? 0;
  const pluginsFailed = health?.pluginsFailed ?? 0;
  const systemStatus = health?.ready
    ? t('dashboard.kpis.healthy', undefined, 'Healthy')
    : t('dashboard.kpis.degraded', undefined, 'Degraded');
  const statusType = health?.ready ? 'success' : 'error';

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <UIIcon name="grip-vertical" size="sm" color="tertiary" className="drag-handle" style={{ cursor: 'grab' }} />
          <span>{t('dashboard.kpis.title', undefined, 'System Status')}</span>
          <UIBadge variant={statusType as 'success' | 'error'} />
        </div>
      }
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: 1, padding: '16px' } }}
    >
      <UIRow gutter={[16, 16]} style={{ height: '100%' }}>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.kpis.statusLabel', undefined, 'Status')}
            value={systemStatus}
            variant={health?.ready ? 'positive' : 'negative'}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.kpis.pluginsMounted', undefined, 'Plugins Mounted')}
            value={t('dashboard.kpis.mountedOfTotal', { mounted: pluginsMounted, total: totalPlugins }, `${pluginsMounted} of ${totalPlugins}`)}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.kpis.failed', undefined, 'Failed')}
            value={pluginsFailed.toString()}
            variant={pluginsFailed > 0 ? 'negative' : 'positive'}
          />
        </UICol>
        <UICol span={6}>
          <KBStatCard
            label={t('dashboard.kpis.redis', undefined, 'Redis')}
            value={health?.redisHealthy
              ? t('dashboard.kpis.healthy', undefined, 'Healthy')
              : health?.redisEnabled
                ? t('dashboard.kpis.unhealthy', undefined, 'Unhealthy')
                : t('dashboard.kpis.disabled', undefined, 'Disabled')}
            variant={health?.redisHealthy ? 'positive' : health?.redisEnabled ? 'negative' : 'default'}
          />
        </UICol>
      </UIRow>
    </UICard>
  );
}
