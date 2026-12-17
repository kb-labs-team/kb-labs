import * as React from 'react';
import { createBrowserRouter, matchPath, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
// Use real auth provider (ADR-0020); old providers/auth-provider kept for migration.
import { useAuth } from './auth/auth-provider';
import { RequireAuth, RequirePermission } from './auth/guards';
import { getStudioAccess } from './auth/studio-access';
import { AdministrationPage, UserAdministrationGuard, AccountGuard } from './modules/admin/administration-page';
import { PlatformOverviewPage } from './modules/admin/platform-overview-page';
import { ApiRoutesPage } from './modules/admin/api-routes-page';
import { PLATFORM_ADMIN_PATHS } from './modules/admin/platform-paths';
import { RegistryV2Provider, useRegistryV2 } from './providers/registry-v2-provider';
import { CommandPaletteProvider, useCommandPalette } from './providers/command-palette-provider';
import { PendingRequests } from './modules/activity/pending-requests';
import { useActivityNavigation } from './modules/activity/use-activity-navigation';
import { useNotifications } from '@kb-labs/studio-data-client';
import { useDataSources } from './providers/data-sources-provider';
import { HealthBanner } from './components/health-banner';
import { NotFoundPage } from './pages/not-found-page';
import { LoginPage } from './pages/login-page';
import { ActivatePage } from './pages/activate-page';
import { SessionsPage } from './pages/sessions-page';
import { ChangePasswordPage } from './pages/change-password-page';
import { ApiTokensPage } from './pages/api-tokens-page';
import { AdminUsersPage } from './pages/admin-users-page';
import { AdminInvitesPage } from './pages/admin-invites-page';
import { ResetPasswordPage } from './pages/reset-password-page';
import { PluginPageV2 } from './routes/plugin-page-v2';
import { PageTransition } from './components/page-transition';
import { createStudioLogger } from './utils/logger';
import { ErrorBoundary } from './components/error-boundary';
import { useSettings } from './providers/settings-provider';
import { NavigationItemsProvider } from './providers/navigation-items-provider';
import { applyNavigationCategories } from './utils/apply-navigation-categories';
import { splitPinnedNavigation } from './utils/navigation-pins';
import { buildPluginNavModel, type PluginNavModel } from './utils/plugin-navigation';
import { PluginContextPanel, usePluginAttention } from './components/plugin-context-panel';
import { ProjectSwitchLoading } from './providers/project-switch-loading';
import { MarketplacePanel } from './modules/plugins/components/marketplace-panel';
import { ProjectContextSelector } from './components/project-context-selector';
import { ProjectBootstrapGate } from './providers/project-bootstrap-gate';
import { useProjectContext } from './providers/project-context-provider';
import { AVAILABLE_ICONS, KBPageLayout, type NavigationItem } from '@/components/ui';

// Module routes
import { dashboardRoutes, dashboardNavigation } from './modules/dashboard/routes';
import { activityRoutes, activityNavigation } from './modules/activity/routes';
import { projectsRoutes, projectsNavigation } from './modules/projects/routes';
import { pluginsRoutes, pluginsNavigation } from './modules/plugins/routes';
import { observabilityRoutes, observabilityNavigation } from './modules/observability/routes';
import { adminNavigation } from './modules/admin/admin-navigation';
import { Palette, PanelsTopLeft, FlaskConical, Shield, ListTree, Folder, Activity } from 'lucide-react';
import { settingsRoutes, settingsNavigation } from './modules/settings/routes';
import { workflowRoutes, workflowNavigation } from './modules/workflow/routes';
import { getStudioEnv } from './config/env';
import { studioComponentEnabled } from './config/components';
// authRoutes removed — the old fake role-select login was replaced by the real LoginPage above.

// Helper function to render icon from available icons registry
function renderPluginIcon(iconName?: string): React.ReactElement | undefined {
  if (!iconName) {return undefined;}

  const IconComponent = AVAILABLE_ICONS[iconName];

  if (!IconComponent) {
    console.warn(`Icon "${iconName}" not available in registry`);
    return undefined;
  }

  return React.createElement(IconComponent, { style: { fontSize: 16 } });
}

const settingsSection: NavigationItem = {
  ...settingsNavigation,
  path: undefined,
  children: [
    { key: 'appearance', path: '/settings', label: 'Appearance', icon: <Palette size={16} /> },
    { key: 'navigation', path: '/settings/navigation', label: 'Navigation', icon: <ListTree size={16} /> },
    { key: 'privacy', path: '/settings/privacy', label: 'Data & Privacy', icon: <Shield size={16} /> },
    { key: 'experimental', path: '/settings/experimental', label: 'Experimental', icon: <FlaskConical size={16} /> },
  ],
};

const systemNavigation: NavigationItem[] = [
  { key: 'home', label: 'Home', children: [
    { ...dashboardNavigation, icon: <PanelsTopLeft size={16} /> },
    { ...activityNavigation, icon: <Activity size={16} /> },
    { ...projectsNavigation, icon: <Folder size={16} /> },
  ] },
  ...(studioComponentEnabled(getStudioEnv(), 'workflow') ? [workflowNavigation] : []),
  observabilityNavigation,
  pluginsNavigation,
];

function LayoutContent() {
  const logger = React.useMemo(() => createStudioLogger('router'), []);

  const auth = useAuth();
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const location = useLocation();
  const navigate = useNavigate();
  const marketplaceActive = location.pathname === '/plugins'
    || location.pathname === '/marketplace'
    || location.pathname.startsWith('/marketplace/');
  const { registry, error } = useRegistryV2();
  const { projectId } = useProjectContext();
  const sources = useDataSources();
  const { settings } = useSettings();
  const commandPalette = useCommandPalette();

  // Notifications hook
  const {
    notifications,
    unreadCount,
    markAsRead,
    markAllAsRead,
    clearAll,
    clearNotification,
  } = useNotifications(sources.observability);

  const handleLogout = React.useCallback(async () => {
    logger.info('User logout initiated');
    await auth.logout();
    navigate('/login');
  }, [auth, logger, navigate]);

  const hasData = registry.plugins.length > 0;
  // Build plugin nav from V2 registry menus
  const pluginNavModel = React.useMemo<PluginNavModel[]>(() => {
    if (!hasData) {return [];}
    return buildPluginNavModel(registry, auth.permissions);
  }, [registry, hasData, auth.permissions]);

  // Only contributed pages can be grouped in personal Apps categories.
  const appItems = React.useMemo<NavigationItem[]>(() => {
    const items: NavigationItem[] = [];

    // Add plugin navigation items
    for (const model of pluginNavModel) {
      if (model.routes.length === 1) {
        // Single page plugin — flat nav item (no submenu)
        const route = model.routes[0]!;
        items.push({
          key: `plugin-${model.pluginId}`,
          label: model.displayName,
          icon: renderPluginIcon(model.icon),
          path: route.path,
        });
      } else if (model.routes.length > 1) {
        // Multi-page plugin — group with children
        items.push({
          key: `plugin-${model.pluginId}`,
          label: model.displayName,
          icon: renderPluginIcon(model.icon),
          children: model.routes.map(route => ({
            key: route.key,
            label: route.label,
            path: route.path,
          })),
        });
      }
    }

    return items;
  }, [pluginNavModel]);

  const attentionPlugins = React.useMemo(() => registry.plugins.filter(plugin =>
    pluginNavModel.some(model => model.pluginId === plugin.pluginId)), [registry, pluginNavModel]);
  const identityScope = JSON.stringify([
    auth.status === 'authenticated' ? [auth.user.tenantId, auth.user.userId] : null,
    [...auth.permissions].sort(),
  ]);
  const activityScope = JSON.stringify([projectId, identityScope]);
  const activityNavigation = useActivityNavigation(activityScope);
  const attention = usePluginAttention(attentionPlugins, projectId, identityScope);
  const activePlugin = React.useMemo(() => {
    let best: { model: PluginNavModel; length: number } | undefined;
    for (const model of pluginNavModel) {
      for (const route of model.routes) {
        if (matchPath({ path: route.path, end: false }, location.pathname) &&
          (!best || route.path.length > best.length)) {
          best = { model, length: route.path.length };
        }
      }
    }
    return best?.model;
  }, [pluginNavModel, location.pathname]);
  const activeContribution = registry.plugins.find(plugin => plugin.pluginId === activePlugin?.pluginId);

  const availableNavItems = React.useMemo(
    () => appItems.map(({ key, label }) => ({ key, label })),
    [appItems],
  );

  const allNavigationItems: NavigationItem[] = [...systemNavigation];
  const { pinned, remaining } = splitPinnedNavigation(appItems, settings.navigation.pinnedKeys);
  allNavigationItems.push(...pinned);
  if (remaining.length) {
    allNavigationItems.push({
      key: 'apps', label: 'Apps',
      children: applyNavigationCategories(remaining, settings.navigation.categories),
    });
  }
  if (access.canAdminister) allNavigationItems.push(adminNavigation(access));
  allNavigationItems.push(settingsSection);
  const annotateAttention = (items: NavigationItem[]): NavigationItem[] => items.map(item => ({
    ...item,
    attentionLabel: item.key === 'apps'
      ? [...attention.entries()].filter(([id]) => !settings.navigation.pinnedKeys.includes(`plugin-${id}`))
        .map(([, label]) => label).join(', ') || undefined
      : item.key.startsWith('plugin-') ? attention.get(item.key.slice('plugin-'.length)) : undefined,
    children: item.children ? annotateAttention(item.children) : undefined,
  }));
  const navigationItems = annotateAttention(allNavigationItems);


  React.useEffect(() => {
    if (error) {
      logger.error('Registry load failure in router', error);
    }
  }, [error, logger]);

  return (
    <NavigationItemsProvider items={availableNavItems}>
      <KBPageLayout
        sidebarProps={{
          items: navigationItems,
          width: 261,
          collapsedWidth: 50,
          contextKey: marketplaceActive ? pluginsNavigation.key
            : location.pathname.startsWith('/account/') ? 'settings'
            : location.pathname.startsWith('/admin/') && access.canAdminister ? 'admin'
            : activePlugin ? `plugin-${activePlugin.pluginId}` : undefined,
          contextPanel: marketplaceActive ? <MarketplacePanel key={projectId} />
            : activePlugin && activeContribution?.panel
              ? <PluginContextPanel key={JSON.stringify([projectId, identityScope, activeContribution])}
                  plugin={activeContribution} model={activePlugin} projectId={projectId} />
              : undefined,
          currentPath: location.pathname,
          currentUrl: location.pathname + location.search + location.hash,
          scope: JSON.stringify([projectId, auth.status === 'authenticated' && auth.user.tenantId, auth.status === 'authenticated' && auth.user.userId]),
          onNavigate: (path) => navigate(path),
          onLogout: access.isMachine ? undefined : () => { void handleLogout(); },
          profileMenuItems: access.isMachine ? undefined : [
            { key: 'settings', label: 'Settings', onClick: () => navigate('/settings') },
            { key: 'sessions', label: 'Sessions', onClick: () => navigate('/account/sessions') },
            { key: 'password', label: 'Change password', onClick: () => navigate('/account/password') },
            { key: 'tokens', label: 'API tokens', onClick: () => navigate('/account/tokens') },
            { key: 'logout', label: 'Logout', danger: true, onClick: () => { void handleLogout(); } },
          ],
          userName: auth.status === 'authenticated' ? auth.user.email : '',
          onOpenSearch: commandPalette.open,
          projectSelector: (collapsed) => <ProjectContextSelector collapsed={collapsed} />,
          notifications,
          pendingRequests: projectId ? close => <PendingRequests key={activityScope} source={sources.activity}
            close={close} onDestination={activityNavigation.openDestination} /> : undefined,
          unreadNotificationsCount: unreadCount,
          onMarkNotificationAsRead: markAsRead,
          onMarkAllNotificationsAsRead: markAllAsRead,
          onClearAllNotifications: clearAll,
          onClearNotification: clearNotification,
          onNotificationClick: (notification) => {
            navigate(`/observability/logs/${notification.id}`);
          },
        }}
      >
        {activityNavigation.dialog}
        <HealthBanner />
        <PageTransition>
          <ProjectSwitchLoading>
            <Outlet />
          </ProjectSwitchLoading>
        </PageTransition>
      </KBPageLayout>
    </NavigationItemsProvider>
  );
}

function Layout() {
  const { projectId } = useProjectContext();
  if (!projectId) { return null; }

  return (
    <RegistryV2Provider projectId={projectId}>
      <CommandPaletteProvider>
        <LayoutContent />
      </CommandPaletteProvider>
    </RegistryV2Provider>
  );
}

export const router = createBrowserRouter([
  // Public routes (no auth required)
  {
    path: '/login',
    element: <LoginPage />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/activate/:token',
    element: <ActivatePage />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/reset-password/:token',
    element: <ResetPasswordPage />,
    errorElement: <ErrorBoundary />,
  },
  // Protected routes (RequireAuth gate before Layout renders)
  {
    element: <RequireAuth><ProjectBootstrapGate><Layout /></ProjectBootstrapGate></RequireAuth>,
    errorElement: <ErrorBoundary />,
    children: [
      ...dashboardRoutes,
      ...activityRoutes,
      ...projectsRoutes,
      ...pluginsRoutes,
      ...observabilityRoutes,
      ...settingsRoutes,
      ...(studioComponentEnabled(getStudioEnv(), 'workflow') ? workflowRoutes : []),
      {
        path: '/admin',
        element: <AdministrationPage />,
        errorElement: <ErrorBoundary />,
      },
      {
        path: PLATFORM_ADMIN_PATHS.ROOT,
        element: <Navigate to={PLATFORM_ADMIN_PATHS.OVERVIEW} replace />,
      },
      {
        path: `${PLATFORM_ADMIN_PATHS.ROOT}/:tab`,
        element: <RequirePermission permission="platform-settings:read"><PlatformOverviewPage /></RequirePermission>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: PLATFORM_ADMIN_PATHS.API_ROUTES,
        element: <RequirePermission permission="platform-settings:read"><ApiRoutesPage /></RequirePermission>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/sessions',
        element: <AccountGuard><SessionsPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/password',
        element: <AccountGuard><ChangePasswordPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/tokens',
        element: <AccountGuard><ApiTokensPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/users',
        element: <UserAdministrationGuard permission="users:read"><AdminUsersPage /></UserAdministrationGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/invites',
        element: <UserAdministrationGuard permission="invites:read"><AdminInvitesPage /></UserAdministrationGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        // V2 plugin pages (Module Federation remotes) — inside layout
        path: '/p/*',
        element: <PluginPageV2 />,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '*',
        element: <NotFoundPage />,
      },
    ],
  },
]);
