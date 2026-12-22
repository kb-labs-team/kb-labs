import { useLocale } from '@kb-labs/studio-hooks';
import { KBStatCard, KBStatGrid } from '@/components/ui';

export function DashboardKpis() {
  const { t } = useLocale();
  return (
    <KBStatGrid columns={4}>
      <KBStatCard
        label={t('dashboard.kpis.auditStatus', undefined, 'Audit Status')}
        value={t('dashboard.common.unavailable', undefined, 'Unavailable')}
      />
      <KBStatCard label={t('dashboard.kpis.packagesOk', undefined, 'Packages OK')} value="-" />
      <KBStatCard label={t('dashboard.kpis.failed', undefined, 'Failed')} value="-" />
      <KBStatCard label={t('dashboard.kpis.warnings', undefined, 'Warnings')} value="-" />
    </KBStatGrid>
  );
}

