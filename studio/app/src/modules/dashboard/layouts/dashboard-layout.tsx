import React from 'react';
import { Outlet } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';

export function DashboardLayout() {
  const { t } = useLocale();
  return (
    <UIPage>
      <UIPageHeader
        title={t('dashboard.layout.title', undefined, 'Dashboard')}
        description={t('dashboard.layout.description', undefined, 'Active project, system health, and installed apps')}
      />

      <Outlet />
    </UIPage>
  );
}
