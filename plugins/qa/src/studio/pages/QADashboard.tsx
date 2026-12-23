import { UIPage, UIPageHeader, UITabs, usePluginI18n } from '@kb-labs/sdk/studio';
import { RunTab } from '../components/RunTab';
import { HealthTab } from '../components/HealthTab';
import { OverviewTab } from '../components/OverviewTab';
import { HistoryTab } from '../components/HistoryTab';
import { TrendsTab } from '../components/TrendsTab';
import { RegressionsTab } from '../components/RegressionsTab';

export default function QADashboard() {
  const { t } = usePluginI18n('@kb-labs/qa');

  const tabs = (
    <UITabs
      syncUrl="search"
      items={[
        { key: 'run', label: t('tabs.run', undefined, 'Run'), children: <RunTab /> },
        { key: 'health', label: t('tabs.health', undefined, 'Health'), children: <HealthTab /> },
        { key: 'overview', label: t('tabs.overview', undefined, 'Overview'), children: <OverviewTab /> },
        { key: 'history', label: t('tabs.history', undefined, 'History'), children: <HistoryTab /> },
        { key: 'trends', label: t('tabs.trends', undefined, 'Trends'), children: <TrendsTab /> },
        { key: 'regressions', label: t('tabs.regressions', undefined, 'Regressions'), children: <RegressionsTab /> },
      ]}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('dashboard.title', undefined, 'QA')}
        description={t('dashboard.description', undefined, 'Build, lint, type check, and test results with baseline tracking and regression detection')}
        tabs={tabs}
      />
    </UIPage>
  );
}
