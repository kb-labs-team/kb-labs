import { Navigate, useLocation, type RouteObject } from 'react-router-dom';
import { PluginsPage } from '../pages/marketplace-page';
import { PackageDetailPage } from '../pages/package-detail-page';
import { McpServerDetailPage } from '../pages/mcp-server-detail-page';
import { DirectInstallPage } from '../pages/direct-install-page';
import { PluginSettingsPage } from '../pages/plugin-settings-page';
import { ErrorBoundary } from '../../../components/error-boundary';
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
  { path: '/marketplace/mcp/:serverId', element: <McpServerDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/package/:scope/:name', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/package/:name', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/registry/:handle/:name', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/installed/:kind/:packageId', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/settings', element: <PluginSettingsPage />, errorElement: <ErrorBoundary /> },
  { path: '/plugins', element: <DirectInstallPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/:pluginId', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
  { path: '/marketplace/:pluginId/:tab', element: <PackageDetailPage />, errorElement: <ErrorBoundary /> },
];

export const pluginsNavigation: NavigationItem = {
  key: 'plugins',
  label: 'Marketplace',
  path: '/marketplace',
};
