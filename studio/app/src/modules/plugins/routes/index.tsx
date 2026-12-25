import { Navigate, useLocation, type RouteObject } from 'react-router-dom';
import { PluginsPage } from '../pages/marketplace-page';
import { PluginDetailPage } from '../pages/plugin-detail-page';
import { InstalledPackageDetailPage } from '../pages/installed-package-detail-page';
import { RegistryPackageDetailPage } from '../pages/registry-package-detail-page';
import { DirectInstallPage } from '../pages/direct-install-page';
import { PluginSettingsPage } from '../pages/plugin-settings-page';
import { ErrorBoundary } from '../../../components/error-boundary';
import { renderIcon } from '../../../routes/helpers';
import type { NavigationItem } from '@/components/ui';

function CatalogRedirect({ source }: { source: 'gateway' | 'registry' }) {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  params.set('tab', 'discover');
  params.set('source', source);
  return <Navigate to={`/marketplace?${params}`} replace />;
}

export const pluginsRoutes: RouteObject[] = [
  { path: '/marketplace', element: <PluginsPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/catalog', element: <CatalogRedirect source="gateway" /> },
  { path: '/marketplace/registry', element: <CatalogRedirect source="registry" /> },
  { path: '/marketplace/registry/:handle/:name', element: <RegistryPackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/installed/:kind/:packageId', element: <InstalledPackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/settings', element: <PluginSettingsPage />, errorElement: <ErrorBoundary /> },
  { path: '/plugins', element: <DirectInstallPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/:pluginId', element: <PluginDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/:pluginId/:tab', element: <PluginDetailPage />, errorElement: <ErrorBoundary /> },
];

export const pluginsNavigation: NavigationItem = {
  key: 'plugins',
  label: 'Marketplace',
  icon: renderIcon('AppstoreOutlined'),
  path: '/marketplace',
};
