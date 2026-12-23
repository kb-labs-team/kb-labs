import * as React from 'react';
import { UIPage, UIPageHeader, UITabs, usePluginI18n } from '@kb-labs/sdk/studio';
import { OverviewTab } from '../components/OverviewTab';
import { ArchitectureTab } from '../components/ArchitectureTab';
import { DebtTab } from '../components/DebtTab';
import { HistoryTab } from '../components/HistoryTab';
import { BuildOrderTab } from '../components/BuildOrderTab';

export default function QualityOverview() {
  const { t } = usePluginI18n('@kb-labs/quality');

  const tabs = (
    <UITabs
      syncUrl="search"
      items={[
        { key: 'overview', label: t('tabs.overview', undefined, 'Overview'), children: <OverviewTab /> },
        { key: 'architecture', label: t('tabs.architecture', undefined, 'Architecture'), children: <ArchitectureTab /> },
        { key: 'debt', label: t('tabs.debt', undefined, 'Debt'), children: <DebtTab /> },
        { key: 'history', label: t('tabs.history', undefined, 'History'), children: <HistoryTab /> },
        { key: 'build-order', label: t('tabs.buildOrder', undefined, 'Build Order'), children: <BuildOrderTab /> },
      ]}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('page.title', undefined, 'Quality')}
        description={t('page.description', undefined, 'Code health, architecture analysis, and trend tracking')}
        tabs={tabs}
      />
    </UIPage>
  );
}
