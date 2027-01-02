import * as React from 'react';
import { createBrowserRouter, matchPath, Navigate, Outlet, useLocation, useMatches, useNavigate } from 'react-router-dom';
// Real auth provider (ADR-0020).
import { useAuth } from './auth/auth-provider';
import { ForbiddenPage, RequireAccess, RequireAuth, RequirePermission } from './auth/guards';
import { getStudioAccess } from './auth/studio-access';
import {
  AdministrationPage,
  HumanOnlyGuard,
  AccountGuard,
  AuditLogGuard,
  RoleManagementGuard,
  TokenManagementGuard,
  PersonalConnectionsGuard,
} from './modules/admin/administration-page';
import { PlatformOverviewPage } from './modules/admin/platform-overview-page';
import { PlatformMcpPage } from './modules/admin/platform-mcp-page';
import { PlatformConnectionsPage } from './modules/admin/platform-connections-page';
import { NodesAdminPage } from './modules/admin/nodes-admin-page';
import { ApiRoutesPage } from './modules/admin/api-routes-page';
import { PLATFORM_ADMIN_PATHS } from './modules/admin/platform-paths';
import { RegistryV2Provider, useRegistryV2 } from './providers/registry-v2-provider';
import { StudioSurfaceHostProvider } from './providers/surface-host-provider';
import { StudioSystemHostProvider } from './providers/system-host-provider';
import { CommandPaletteProvider, useCommandPalette } from './providers/command-palette-provider';
import { PendingRequests } from './modules/activity/pending-requests';
import { useActivityNavigation } from './modules/activity/use-activity-navigation';
import { useNotifications } from '@kb-labs/studio-data-client';
import { useDataSources } from './providers/data-sources-provider';
import { HealthBanner } from './components/health-banner';
import { UpdateBanner } from './components/update-banner';
import { EmailCollisionBanner } from './components/auth/email-collision-banner';
import { UpdatesPage } from './modules/admin/updates-page';
import { NotFoundPage } from './pages/not-found-page';
import { LoginPage } from './pages/login-page';
import { ActivatePage } from './pages/activate-page';
import { SessionsPage } from './pages/sessions-page';
import { ChangePasswordPage } from './pages/change-password-page';
import { ApiTokensPage } from './pages/api-tokens-page';
import { AccountConnectionsPage } from './pages/account-connections-page';
import { AccountIdentitiesPage } from './pages/account-identities-page';
import { AdminAuthenticationPage } from './pages/admin-authentication-page';
import { AdminUsersPage } from './pages/admin-users-page';
import { AdminInvitesPage } from './pages/admin-invites-page';
import { AdminRolesPage } from './pages/admin-roles-page';
import { AdminPlatformAppsPage } from './pages/admin-platform-apps-page';
import { AdminQuotasPage } from './pages/admin-quotas-page';
import { AccountQuotasPage } from './pages/account-quotas-page';
import { AdminAuditPage } from './pages/admin-audit-page';
import { ProjectAccessPage } from './pages/project-access-page';
import { RecoverOwnerPage } from './pages/recover-owner-page';
import { ResetPasswordPage } from './pages/reset-password-page';
import { PluginPageV2 } from './routes/plugin-page-v2';
import { PageTransition } from './components/page-transition';
import { createStudioLogger } from './utils/logger';
import { ErrorBoundary } from './components/error-boundary';
import { STUDIO_NAVIGATION_SECTIONS } from '@kb-labs/plugin-contracts/studio-navigation';
import { useSettings } from './providers/settings-provider';
import { useStudioTheme } from './hooks/use-studio-theme';
import { useManifestI18nBundle } from './i18n/use-manifest-i18n';
import { ShortcutsHelpModal } from './components/shortcuts-help-modal';
import {
  canRunCoreShortcut,
  GO_TO_SEQUENCE_MAP,
  isHelpShortcut,
  matchModifierShortcut,
} from './utils/hotkeys';
import { NavigationItemsProvider } from './providers/navigation-items-provider';
import { buildAppsNavigation, getOrderedSections, resolveAppSection, type AppNavigationEntry } from './utils/build-apps-navigation';
import { splitPinnedNavigation } from './utils/navigation-pins';
import { buildPluginNavModel, type PluginNavModel } from './utils/plugin-navigation';
import { canMountPluginPanel } from './utils/plugin-access';
import { PluginContextPanel, usePluginAttention } from './components/plugin-context-panel';
import { ProjectSwitchLoading } from './providers/project-switch-loading';
import { MarketplacePanel } from './modules/plugins/components/marketplace-panel';
import { ProjectContextSelector } from './components/project-context-selector';
import { ProjectBootstrapGate, isOrgScopedStudioPath } from './providers/project-bootstrap-gate';
import { useProjectContext } from './providers/project-context-provider';
import { AVAILABLE_ICONS, KBPageLayout, PluginMonogram, type NavigationItem } from '@/components/ui';
import { ShellBackProvider, useHostBridge, useLocale, useViewport } from '@kb-labs/studio-hooks';
import { UIButton, UIIcon } from '@kb-labs/studio-ui-kit';
import sidebarStyles from '@/components/ui/kb-sidebar.module.css';

// Module routes
import { dashboardRoutes, dashboardNavigation } from './modules/dashboard/routes';
import { activityRoutes, activityNavigation as activityNavigationItem } from './modules/activity/routes';
import { projectsRoutes, projectsNavigation } from './modules/projects/routes';
import { pluginsRoutes, pluginsNavigation } from './modules/plugins/routes';
import { observabilityRoutes, observabilityNavigation } from './modules/observability/routes';
import { OBSERVABILITY_PATHS } from './modules/observability/paths';
import { adminNavigation } from './modules/admin/admin-navigation';
import { buildSettingsNavigation } from './modules/settings/settings-navigation';
import { settingsRoutes, settingsNavigation } from './modules/settings/routes';

// Helper function to render icon from available icons registry, falling back to a letter monogram
function renderPluginIcon(iconName: string | undefined, label: string): React.ReactElement {
  const IconComponent = iconName ? AVAILABLE_ICONS[iconName] : undefined;

  if (!IconComponent) {
    return <PluginMonogram label={label} />;
  }

  return React.createElement(IconComponent, { style: { fontSize: 16 } });
}

const BUILTIN_SECTION_LABELS = new Map<string, string>(
  STUDIO_NAVIGATION_SECTIONS.map((section) => [section.id, section.label]),
);

const settingsSection: NavigationItem = {
  ...settingsNavigation,
  path: undefined,
  children: [
    { key: 'general', path: '/settings', label: 'General', icon: <UIIcon name="palette" size="base" /> },
    { key: 'navigation', path: '/settings/navigation', label: 'Navigation', icon: <UIIcon name="list-tree" size="base" /> },
  ],
};

const systemNavigation: NavigationItem[] = [
  { key: 'home', label: 'Home', children: [
    { ...dashboardNavigation, icon: <UIIcon name="panels-top-left" size="base" /> },
    { ...activityNavigationItem, icon: <UIIcon name="activity" size="base" /> },
    { ...projectsNavigation, icon: <UIIcon name="folder" size="base" /> },
  ] },
  observabilityNavigation,
  pluginsNavigation,
];

function LayoutContent() {
  const logger = React.useMemo(() => createStudioLogger('router'), []);

  const auth = useAuth();
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const location = useLocation();
  const matches = useMatches();
  const navigate = useNavigate();
  const { isMobile } = useViewport();
  const isNotFound = matches.some((m) => Boolean((m.handle as { notFound?: boolean } | undefined)?.notFound));
  const marketplaceActive = location.pathname === '/plugins'
    || location.pathname === '/marketplace'
    || location.pathname.startsWith('/marketplace/');
  const { registry, error } = useRegistryV2();
  const { projectId } = useProjectContext();
  const sources = useDataSources();
  const { settings, updateSettings } = useSettings();
  const { resolvedTheme, setTheme } = useStudioTheme();
  const { locale, t } = useLocale();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const commandPalette = useCommandPalette();
  const hostBridge = useHostBridge();
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);

  const localizedSystemNavigation = React.useMemo<NavigationItem[]>(() => [
    {
      key: 'home',
      label: t('nav.home', undefined, 'Home'),
      children: [
        { ...dashboardNavigation, label: t('nav.dashboard', undefined, 'Dashboard'), icon: <UIIcon name="panels-top-left" size="base" /> },
        { ...activityNavigationItem, label: t('nav.activity', undefined, 'Activity'), icon: <UIIcon name="activity" size="base" /> },
        { ...projectsNavigation, label: t('nav.projects', undefined, 'Projects'), icon: <UIIcon name="folder" size="base" /> },
      ],
    },
    {
      ...observabilityNavigation,
      label: t('nav.observability', undefined, 'Observability'),
      children: observabilityNavigation.children?.map((child) => {
        const tabKey = child.key === 'observability-prometheus' ? 'metrics' : child.key === 'observability-logs' ? 'logs' : child.key;
        return { ...child, label: t(`nav.observabilityTabs.${tabKey}`, undefined, child.label) };
      }),
    },
    ...(access.canViewMarketplace
      ? [{ ...pluginsNavigation, label: t('nav.marketplace', undefined, 'Marketplace') }]
      : []),
  ], [t, access.canViewMarketplace]);

  const canManageProjectAccess =
    auth.status === 'authenticated' &&
    !access.isMachine &&
    (auth.permissions.has('*') ||
      auth.permissions.has('project:members:manage') ||
      auth.permissions.has('users:read'));
  const localizedSettingsSection = React.useMemo<NavigationItem>(
    () => buildSettingsNavigation({ access, canManageProjectAccess, t }),
    [access, canManageProjectAccess, t],
  );

  // Suppress idle global /logs/stream SSE while inspecting History logs (S-378.4)
  // and skip it for non-operator users in secured mode (route requires USERS_READ).
  const logsSearchParams = React.useMemo(() => new URLSearchParams(location.search), [location.search]);
  const isLogsHistoryView =
    location.pathname === OBSERVABILITY_PATHS.LOGS && logsSearchParams.get('mode') !== 'live';
  const canStreamLogs = auth.status === 'authenticated' && (
    Boolean(access.isLocalOperator) || access.canViewUsers
  );

  // Notifications hook
  const {
    notifications,
    unreadCount,
    markAsRead,
    markAllAsRead,
    clearAll,
    clearNotification,
  } = useNotifications(sources.observability, undefined, !isLogsHistoryView && canStreamLogs);

  const handleLogout = React.useCallback(async () => {
    logger.info('User logout initiated');
    const result = await auth.logout();
    if (result && typeof result === 'object' && result.upstreamLogoutUrl) {
      return;
    }
    if (result && typeof result === 'object' && result.proxyManaged) {
      navigate('/login?logout=proxy-managed&noAutoSso=1');
      return;
    }
    navigate('/login?noAutoSso=1');
  }, [auth, logger, navigate]);

  const hasData = registry.plugins.length > 0;
  // Build plugin nav from V2 registry menus (gated on live project permissions)
  const pluginNavModel = React.useMemo<PluginNavModel[]>(() => {
    if (!hasData || auth.isProjectPermissionsLoading) {
      return [];
    }
    return buildPluginNavModel(registry, auth.permissions, {
      enforcePluginAccess: auth.enforcePluginAccess,
      manifestI18n,
      locale,
    });
  }, [
    registry,
    hasData,
    auth.permissions,
    auth.isProjectPermissionsLoading,
    auth.enforcePluginAccess,
    manifestI18n,
    locale,
  ]);

  const orderedSections = React.useMemo(
    () => getOrderedSections(settings.navigation),
    [settings.navigation],
  );

  // Build Apps navigation entries with uniform icons/monograms, collapsible multi-page rows, and per-row actions.
  const appEntries = React.useMemo<AppNavigationEntry[]>(() => {
    const { pinnedKeys, placement, hidden } = settings.navigation;
    const pinnedSet = new Set(pinnedKeys);
    const hiddenSet = new Set(hidden);

    return pluginNavModel.flatMap((model) => {
      if (model.routes.length === 0) { return []; }
      const itemKey = `plugin-${model.pluginId}`;
      const isPinned = pinnedSet.has(itemKey);
      const declaredLabel = t(
        `nav.sections.${model.section}`,
        undefined,
        BUILTIN_SECTION_LABELS.get(model.section) ?? 'Other',
      );
      const effectiveSection = resolveAppSection(itemKey, model.section, settings.navigation);
      const hasOverride = itemKey in placement && placement[itemKey] !== undefined;

      const setPlacement = (sectionId: string | undefined) => {
        const nextPlacement = { ...placement };
        if (sectionId === undefined) {
          delete nextPlacement[itemKey];
        } else {
          nextPlacement[itemKey] = sectionId;
        }
        updateSettings({ navigation: { ...settings.navigation, placement: nextPlacement } });
      };

      const togglePin = () => {
        const nextPinned = isPinned
          ? pinnedKeys.filter((k) => k !== itemKey)
          : [...pinnedKeys, itemKey];
        updateSettings({ navigation: { ...settings.navigation, pinnedKeys: nextPinned } });
      };

      const hideApp = () => {
        if (hiddenSet.has(itemKey)) { return; }
        updateSettings({
          navigation: {
            ...settings.navigation,
            hidden: [...hidden, itemKey],
          },
        });
      };

      const actions = [
        {
          key: 'pin',
          label: isMobile
            ? (isPinned
                ? t('shell.unpinFromDock', undefined, 'Unpin from dock')
                : t('shell.pinToDock', undefined, 'Pin to dock'))
            : (isPinned
                ? t('shell.unpinFromSidebar', undefined, 'Unpin from sidebar')
                : t('shell.pinToSidebar', undefined, 'Pin to sidebar')),
          onClick: togglePin,
        },
        {
          key: 'move',
          label: t('shell.moveToSection', undefined, 'Move to section'),
          children: [
            ...orderedSections.map((sec) => ({
              key: `move-${sec.id}`,
              label: BUILTIN_SECTION_LABELS.has(sec.id) ? t(`nav.sections.${sec.id}`, undefined, sec.label) : sec.label,
              icon: sec.id === effectiveSection ? <UIIcon name="check" size="sm" /> : undefined,
              onClick: () => setPlacement(sec.id),
            })),
            { type: 'divider' as const, key: 'move-divider' },
            {
              key: 'move-default',
              label: t('shell.moveToDefaultSection', { section: declaredLabel }, `Default (${declaredLabel})`),
              disabled: !hasOverride,
              onClick: () => setPlacement(undefined),
            },
          ],
        },
        {
          key: 'hide',
          label: t('shell.hideApp', undefined, 'Hide'),
          onClick: hideApp,
        },
        { type: 'divider' as const, key: 'customize-divider' },
        {
          key: 'customize',
          label: isMobile
            ? t('shell.customizeMenu', undefined, 'Customize menu…')
            : t('shell.customizeSidebar', undefined, 'Customize sidebar…'),
          onClick: () => navigate('/settings/navigation'),
        },
      ];

      const icon = renderPluginIcon(model.icon, model.displayName);
      const item: NavigationItem = model.routes.length === 1
        ? {
            key: itemKey,
            label: model.displayName,
            icon,
            path: model.routes[0]!.path,
            actions,
          }
        : {
            key: itemKey,
            label: model.displayName,
            icon,
            collapsible: true,
            actions,
            children: model.routes.map((route) => ({
              key: route.key,
              label: route.label,
              path: route.path,
            })),
          };

      return [{ item, section: model.section }];
    });
  }, [pluginNavModel, settings.navigation, orderedSections, updateSettings, navigate, locale, t, isMobile]);

  const appItems = React.useMemo(() => appEntries.map((entry) => entry.item), [appEntries]);
  const appEntryByKey = React.useMemo(
    () => new Map(appEntries.map((entry) => [entry.item.key, entry])),
    [appEntries],
  );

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
      const contribution = registry.plugins.find((p) => p.pluginId === model.pluginId);
      for (const page of contribution?.pages ?? []) {
        if (matchPath({ path: page.route, end: false }, location.pathname) &&
          (!best || page.route.length > best.length)) {
          best = { model, length: page.route.length };
        }
      }
    }
    return best?.model;
  }, [pluginNavModel, registry.plugins, location.pathname]);
  const activeContribution = registry.plugins.find(plugin => plugin.pluginId === activePlugin?.pluginId);
  const isPluginPage = Boolean(activePlugin);

  // Standardized, layout-independent, plugin-safe keyboard shortcuts + native shell menu commands.
  React.useEffect(() => {
    let pendingG = false;
    let gTimer: number | undefined;
    const clearG = () => {
      pendingG = false;
      if (gTimer !== undefined) {
        window.clearTimeout(gTimer);
        gTimer = undefined;
      }
    };

    const dispatchCommand = (id: string) => {
      if (id === 'open-settings') {
        navigate('/settings');
      } else if (id === 'open-shortcuts') {
        setShortcutsOpen(true);
      }
    };

    const onMenuCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail;
      if (detail?.id) {
        dispatchCommand(detail.id);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const modId = matchModifierShortcut(event);
      if (modId && modId !== 'commandPalette') {
        event.preventDefault();
        clearG();
        switch (modId) {
          case 'settings':
            navigate('/settings');
            return;
          case 'toggleSidebar':
            window.dispatchEvent(new CustomEvent('kb-studio:command', { detail: { id: 'toggle-sidebar' } }));
            return;
          case 'navBack':
            navigate(-1);
            return;
          case 'navForward':
            navigate(1);
            return;
          case 'toggleTheme':
            setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
            return;
          default:
            return;
        }
      }

      if (!canRunCoreShortcut(event, { isPluginPage, overlayOpen: commandPalette.isOpen || shortcutsOpen })) {
        clearG();
        return;
      }

      if (isHelpShortcut(event)) {
        event.preventDefault();
        clearG();
        setShortcutsOpen(true);
        return;
      }

      if (pendingG) {
        const dest = GO_TO_SEQUENCE_MAP.get(event.code);
        clearG();
        if (dest?.path) {
          event.preventDefault();
          navigate(dest.path);
        }
        return;
      }

      if (!event.shiftKey && event.code === 'KeyG') {
        pendingG = true;
        gTimer = window.setTimeout(clearG, 800);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('kb-studio:command', onMenuCommand);
    return () => {
      clearG();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('kb-studio:command', onMenuCommand);
    };
  }, [navigate, resolvedTheme, setTheme, isPluginPage, commandPalette.isOpen, shortcutsOpen]);

  const availableNavItems = React.useMemo(
    () => appEntries.map(({ item, section }) => ({ key: item.key, label: item.label, section })),
    [appEntries],
  );

  const hiddenAvailableCount = React.useMemo(() => {
    const hiddenSet = new Set(settings.navigation.hidden);
    return appEntries.filter((entry) => hiddenSet.has(entry.item.key)).length;
  }, [appEntries, settings.navigation.hidden]);

  const allNavigationItems: NavigationItem[] = [...localizedSystemNavigation];
  const { pinned, remaining } = splitPinnedNavigation(appItems, settings.navigation.pinnedKeys);
  allNavigationItems.push(...pinned.map((item) => ({ ...item, pinned: true })));
  if (remaining.length) {
    const remainingEntries = remaining.flatMap((item) => {
      const entry = appEntryByKey.get(item.key);
      return entry ? [entry] : [];
    });
    const localizedAppsChildren = buildAppsNavigation(remainingEntries, settings.navigation).map((group) => {
      if (group.type !== 'group') { return group; }
      const sectionId = group.key.startsWith('section-') ? group.key.slice('section-'.length) : group.key;
      return BUILTIN_SECTION_LABELS.has(sectionId)
        ? { ...group, label: t(`nav.sections.${sectionId}`, undefined, group.label) }
        : group;
    });
    allNavigationItems.push({
      key: 'apps', label: t('nav.apps', undefined, 'Apps'),
      children: localizedAppsChildren,
    });
  }
  if (access.canAdminister) {
    const adminItem = adminNavigation(access, locale);
    allNavigationItems.push({ ...adminItem, label: t('nav.administration', undefined, adminItem.label) });
  }
  allNavigationItems.push(localizedSettingsSection);
  const hiddenSet = new Set(settings.navigation.hidden);
  const annotateAttention = (items: NavigationItem[]): NavigationItem[] => items.map(item => ({
    ...item,
    attentionLabel: item.key === 'apps'
      ? [...attention.entries()].filter(([id]) => {
          const itemKey = `plugin-${id}`;
          return !settings.navigation.pinnedKeys.includes(itemKey) && !hiddenSet.has(itemKey);
        }).map(([, label]) => label).join(', ') || undefined
      : item.key.startsWith('plugin-') ? attention.get(item.key.slice('plugin-'.length)) : undefined,
    children: item.children ? annotateAttention(item.children) : undefined,
  }));
  const navigationItems = annotateAttention(allNavigationItems);

  const appsPanelFooter = (
    <>
      {access.canViewMarketplace && (
        <UIButton variant="text" htmlType="button" className={sidebarStyles.panelLink} onClick={() => navigate('/marketplace')}>
          <span className={sidebarStyles.panelLinkIcon}><UIIcon name="plus" size="sm" /></span>
          <span className={sidebarStyles.panelLinkLabel}>{t('shell.manageApps', undefined, 'Manage apps')}</span>
        </UIButton>
      )}
      {hiddenAvailableCount > 0 && (
        <UIButton variant="text" htmlType="button" className={sidebarStyles.panelLink} onClick={() => navigate('/settings/navigation')}>
          <span className={sidebarStyles.panelLinkIcon}><UIIcon name="eye-off" size="sm" /></span>
          <span className={sidebarStyles.panelLinkLabel}>
            {t('shell.hiddenAppsCount', { count: hiddenAvailableCount }, `Hidden apps (${hiddenAvailableCount})`)}
          </span>
        </UIButton>
      )}
    </>
  );


  React.useEffect(() => {
    if (error) {
      logger.error('Registry load failure in router', error);
    }
  }, [error, logger]);

  return (
    <NavigationItemsProvider items={availableNavItems}>
      <KBPageLayout
        breadcrumbTitle={isNotFound ? t('shell.notFound', undefined, 'Not Found') : undefined}
        sidebarProps={{
          items: navigationItems,
          width: 272,
          collapsedWidth: 52,
          contextKey: marketplaceActive ? pluginsNavigation.key
            : location.pathname.startsWith('/account/') ? 'settings'
            : location.pathname.startsWith('/admin/') && access.canAdminister ? 'admin'
            : activePlugin ? `plugin-${activePlugin.pluginId}` : undefined,
          renderContextPanel: (closeOverlay) => marketplaceActive
            ? <MarketplacePanel key={projectId} onAfterNavigate={closeOverlay} />
            : activePlugin && activeContribution?.panel && !auth.isProjectPermissionsLoading &&
                canMountPluginPanel(activeContribution, auth.permissions, { enforcePluginAccess: auth.enforcePluginAccess })
                ? <PluginContextPanel key={JSON.stringify([projectId, identityScope, activeContribution])}
                    plugin={activeContribution} model={activePlugin} projectId={projectId}
                    onAfterNavigate={closeOverlay} />
                : undefined,
          hasContextPanel: Boolean(
            marketplaceActive ||
              (activePlugin &&
                activeContribution?.panel &&
                !auth.isProjectPermissionsLoading &&
                canMountPluginPanel(activeContribution, auth.permissions, {
                  enforcePluginAccess: auth.enforcePluginAccess,
                })),
          ),
          expandedKeys: settings.navigation.expanded,
          onExpandedChange: (expanded) => updateSettings({ navigation: { ...settings.navigation, expanded } }),
          onReorderPinned: (nextVisibleOrder) => {
            const seen = new Set(nextVisibleOrder);
            const preservedTail = settings.navigation.pinnedKeys.filter((key) => !seen.has(key));
            updateSettings({
              navigation: {
                ...settings.navigation,
                pinnedKeys: [...nextVisibleOrder, ...preservedTail],
              },
            });
          },
          panelFooter: appsPanelFooter,
          currentPath: location.pathname,
          currentUrl: location.pathname + location.search + location.hash,
          scope: JSON.stringify([projectId, auth.status === 'authenticated' && auth.user.tenantId, auth.status === 'authenticated' && auth.user.userId]),
          onNavigate: (path) => navigate(path),
          onLogout: access.isMachine ? undefined : () => { void handleLogout(); },
          profileMenuItems: access.isMachine
            ? [
                ...(access.canManageApiTokens
                  ? [{ key: 'tokens', label: t('shell.apiTokens', undefined, 'API tokens'), onClick: () => navigate('/account/tokens') }]
                  : []),
                ...(!isMobile
                  ? [{ key: 'shortcuts', label: t('shell.keyboardShortcuts', undefined, 'Keyboard shortcuts'), onClick: () => setShortcutsOpen(true) }]
                  : []),
                ...(hostBridge.openServerSwitcher
                  ? [{ key: 'switch-server', label: t('shell.switchServer', undefined, 'Switch server…'), onClick: () => hostBridge.openServerSwitcher?.() }]
                  : []),
                { key: 'settings', label: t('nav.settings', undefined, 'Settings'), onClick: () => navigate('/settings') },
              ]
            : [
                { key: 'settings', label: t('nav.settings', undefined, 'Settings'), onClick: () => navigate('/settings') },
                { key: 'sessions', label: t('shell.accountSessions', undefined, 'Sessions'), onClick: () => navigate('/account/sessions') },
                { key: 'identities', label: t('shell.signInMethods', undefined, 'Sign-in methods'), onClick: () => navigate('/account/identities') },
                { key: 'password', label: t('shell.changePassword', undefined, 'Change password'), onClick: () => navigate('/account/password') },
                { key: 'tokens', label: t('shell.apiTokens', undefined, 'API tokens'), onClick: () => navigate('/account/tokens') },
                ...(!isMobile
                  ? [{ key: 'shortcuts', label: t('shell.keyboardShortcuts', undefined, 'Keyboard shortcuts'), onClick: () => setShortcutsOpen(true) }]
                  : []),
                ...(hostBridge.openServerSwitcher
                  ? [{ key: 'switch-server', label: t('shell.switchServer', undefined, 'Switch server…'), onClick: () => hostBridge.openServerSwitcher?.() }]
                  : []),
                { key: 'logout', label: t('shell.signOut', undefined, 'Logout'), danger: true, onClick: () => { void handleLogout(); } },
              ],
          userName: auth.status === 'authenticated' ? auth.user.email : '',
          onOpenSearch: commandPalette.open,
          onOpenShortcuts: () => setShortcutsOpen(true),
          mobileProjectSelector: () => <ProjectContextSelector variant="compact" onManageProjects={() => navigate('/projects')} />,
          barProjectSelector: () => <ProjectContextSelector variant="bar" onManageProjects={() => navigate('/projects')} />,
          notifications,
          pendingRequests: projectId ? close => <PendingRequests key={activityScope} source={sources.activity}
            close={close} onDestination={activityNavigation.openDestination} /> : undefined,
          unreadNotificationsCount: unreadCount,
          onMarkNotificationAsRead: markAsRead,
          onMarkAllNotificationsAsRead: markAllAsRead,
          onClearAllNotifications: clearAll,
          onClearNotification: clearNotification,
          onNotificationClick: (notification) => {
            if (notification.logId) {
              navigate(`/observability/logs/${encodeURIComponent(notification.logId)}`);
              return;
            }
            const qs = new URLSearchParams({ mode: 'history' });
            if (notification.executionId) {
              qs.set('executionId', notification.executionId);
            } else if (notification.traceId) {
              qs.set('traceId', notification.traceId);
            } else {
              qs.set('level', notification.level === 'warn' ? 'warn,error,fatal' : 'error,fatal');
            }
            navigate(`/observability/logs?${qs.toString()}`);
          },
        }}
      >
        {activityNavigation.dialog}
        <ShortcutsHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        <HealthBanner />
        <UpdateBanner />
        <EmailCollisionBanner />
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
  const auth = useAuth();
  const refreshPermissions = auth.refreshPermissions;

  // Ensure initial restored projectId loads project-scoped permissions once authenticated.
  React.useEffect(() => {
    if (
      auth.status === 'authenticated' &&
      projectId &&
      refreshPermissions &&
      auth.activePermissionsProjectId !== projectId &&
      !auth.isProjectPermissionsLoading
    ) {
      void refreshPermissions(projectId);
    }
  }, [
    auth.status,
    projectId,
    refreshPermissions,
    auth.activePermissionsProjectId,
    auth.isProjectPermissionsLoading,
  ]);

  if (!projectId && !isOrgScopedStudioPath(location.pathname)) { return null; }

  return (
    <RegistryV2Provider projectId={projectId}>
      <StudioSurfaceHostProvider>
        <StudioSystemHostProvider>
          <CommandPaletteProvider>
            <ShellBackProvider>
              <LayoutContent />
            </ShellBackProvider>
          </CommandPaletteProvider>
        </StudioSystemHostProvider>
      </StudioSurfaceHostProvider>
    </RegistryV2Provider>
  );
}

const guardedPluginsRoutes = pluginsRoutes.map((route) => {
  // Keep /marketplace/settings outside the Marketplace admin guard so users can edit
  // their own userOverridable plugin preferences (ADR-0065 / S-418).
  if (route.path === '/marketplace/settings' || !route.element) {
    return route;
  }
  return {
    ...route,
    element: <RequireAccess check={(access) => access.canViewMarketplace}>{route.element}</RequireAccess>,
  };
});

export const router = createBrowserRouter([
  // Public routes (no auth required)
  {
    path: '/login',
    element: <LoginPage />,
    errorElement: <ErrorBoundary />,
  },
  {
    path: '/recover',
    element: <RecoverOwnerPage />,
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
      ...guardedPluginsRoutes,
      ...observabilityRoutes,
      ...settingsRoutes,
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
        path: PLATFORM_ADMIN_PATHS.APPS,
        element: (
          <RequirePermission permission="platform-settings:read">
            <AdminPlatformAppsPage />
          </RequirePermission>
        ),
      },
      {
        path: PLATFORM_ADMIN_PATHS.QUOTAS,
        element: (
          <RequireAccess check={(access) => Boolean(access.canViewQuotas)}>
            <AdminQuotasPage />
          </RequireAccess>
        ),
        errorElement: <ErrorBoundary />,
      },
      {
        path: PLATFORM_ADMIN_PATHS.CONNECTIONS,
        element: (
          <RequirePermission permission="platform-settings:read">
            <PlatformConnectionsPage />
          </RequirePermission>
        ),
        errorElement: <ErrorBoundary />,
      },
      {
        path: PLATFORM_ADMIN_PATHS.NODES,
        element: <RequirePermission permission="platform-settings:read"><NodesAdminPage /></RequirePermission>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: PLATFORM_ADMIN_PATHS.MCP,
        element: <RequireAccess check={(access) => access.canViewMcp}><PlatformMcpPage /></RequireAccess>,
        errorElement: <ErrorBoundary />,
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
        path: PLATFORM_ADMIN_PATHS.UPDATES,
        element: <RequirePermission permission="platform-settings:read"><UpdatesPage /></RequirePermission>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/sessions',
        element: <AccountGuard><SessionsPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/identities',
        element: <AccountGuard><AccountIdentitiesPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/password',
        element: <AccountGuard><ChangePasswordPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/tokens',
        element: <TokenManagementGuard><ApiTokensPage /></TokenManagementGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/connections',
        element: <PersonalConnectionsGuard><AccountConnectionsPage /></PersonalConnectionsGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/account/quotas',
        element: <AccountGuard><AccountQuotasPage /></AccountGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/audit',
        element: <AuditLogGuard><AdminAuditPage /></AuditLogGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/users',
        element: <AdminUsersPage />,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/roles',
        element: <RoleManagementGuard><AdminRolesPage /></RoleManagementGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/authentication',
        element: (
          <RequireAccess
            check={(access) =>
              Boolean(
                access.canViewAuthProviders ||
                  access.canManageIdpMappings ||
                  access.isLocalOperator,
              )
            }
          >
            <AdminAuthenticationPage />
          </RequireAccess>
        ),
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/admin/invites',
        element: <AdminInvitesPage />,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/projects/:projectId/access',
        element: <HumanOnlyGuard><ProjectAccessPage /></HumanOnlyGuard>,
        errorElement: <ErrorBoundary />,
      },
      {
        path: '/settings/access',
        element: <HumanOnlyGuard><ProjectAccessPage /></HumanOnlyGuard>,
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
        handle: { notFound: true },
      },
    ],
  },
]);
