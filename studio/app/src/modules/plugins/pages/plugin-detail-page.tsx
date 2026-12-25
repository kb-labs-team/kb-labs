import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  UISkeleton,
  UIButton,
  UITabs,
  type UITabItem,
  UIEmptyState,
  UIIcon,
  UIPage,
  UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { usePlatformPlugins, useProjectPlugins } from '@kb-labs/studio-data-client';
import type { MarketplaceInstalledPackage, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { MarketplaceBackLink, permissionLabels } from '../components/marketplace-detail-helpers';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useProjectContext } from '@/providers/project-context-provider';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';
import { OverviewTab } from '../components/plugin-detail/overview-tab';
import { CapabilitiesTab } from '../components/plugin-detail/capabilities-tab';
import { PermissionsView } from '../components/plugin-detail/permissions-view';
import { ChangelogTab } from '../components/plugin-detail/changelog-tab';
import { RawManifestDrawer } from '../components/plugin-detail/raw-manifest-drawer';
import styles from '../components/marketplace-detail.module.css';

export function PluginDetailPage() {
  const { locale, t } = useLocale();
  const { pluginId: encodedPluginId, tab } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const { plugins: pluginsSource, projectPlugins, marketplaceInventory } = useDataSources();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { registry } = useRegistryV2();
  const canInstall = canManagePackage(useAuth(), 'plugin');
  const { data: installedProjectPlugins, isLoading: installedProjectLoading, isError: projectInventoryError, refetch: refetchProject } = useProjectPlugins(projectPlugins, projectId);
  const { data: installedPlatformPlugins, isLoading: installedPlatformLoading, isError: platformInventoryError, refetch: refetchPlatform } = usePlatformPlugins(marketplaceInventory);
  const installedPluginsLoading = (Boolean(projectId) && installedProjectLoading) || installedPlatformLoading;
  const inventoryError = (Boolean(projectId) && projectInventoryError) || platformInventoryError;
  const refetch = () => {
    if (projectId && projectInventoryError) void refetchProject();
    if (platformInventoryError) void refetchPlatform();
  };
  const [loading, setLoading] = useState(true);
  const [plugin, setPlugin] = useState<PluginManifestEntry | null>(null);
  const [apiBasePath, setApiBasePath] = useState<string>('');
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [manifestDrawerOpen, setManifestDrawerOpen] = useState(false);
  const [installRequest, setInstallRequest] = useState<MarketplaceInstallRequest | null>(null);

  // README state — loaded eagerly, Overview is the default tab
  const [readmeContent, setReadmeContent] = useState<string | null>(null);
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState<string | null>(null);
  const [readmeLoaded, setReadmeLoaded] = useState(false);

  const pluginId = encodedPluginId ? decodeURIComponent(encodedPluginId) : '';
  const activeTabKey = tab ?? 'overview';
  const changelogQuery = useQuery({
    queryKey: ['marketplace', 'changelog', pluginId],
    queryFn: () => pluginsSource.getPluginChangelog(pluginId),
    enabled: Boolean(plugin) && activeTabKey === 'changelog',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const visitedPlugin = plugin?.pluginId === pluginId ? plugin : null;
  const visitedLocalizedName = visitedPlugin && locale !== 'en'
    ? manifestI18n[visitedPlugin.pluginId]?.manifest?.display?.name
    : undefined;
  useMarketplaceVisit(visitedLocalizedName || visitedPlugin?.manifest.display?.name || visitedPlugin?.manifest.id,
    visitedPlugin ? 'plugin:' + visitedPlugin.pluginId : undefined,
    visitedPlugin?.manifest.display?.icon ?? registry.plugins.find(item => item.pluginId === visitedPlugin?.pluginId)?.menus?.find(menu => !menu.parentId)?.icon);


  const loadPlugin = useCallback(async () => {
    try {
      setLoading(true);
      const result = await pluginsSource.getPlugins();
      const found = result.manifests.find((p) => p.pluginId === pluginId);
      setPlugin(found || null);
      setApiBasePath(result.apiBasePath || '');
    } catch (err) {
      console.error('Failed to load plugin:', err);
    } finally {
      setLoading(false);
    }
  }, [pluginId, pluginsSource]);

  useEffect(() => {
    loadPlugin();
  }, [loadPlugin]);

  // Load README on mount — Overview is the default tab; Changelog is lazy-loaded on tab click
  useEffect(() => {
    if (!plugin || readmeLoaded || readmeLoading) return;
    setReadmeLoading(true);
    pluginsSource.getPluginReadme(plugin.pluginId)
      .then((content) => {
        setReadmeContent(content);
      })
      .catch((err) => {
        setReadmeError(err instanceof Error ? err.message : t('plugins.detail.readmeLoadError', undefined, 'Failed to load README'));
      })
      .finally(() => {
        setReadmeLoaded(true);
        setReadmeLoading(false);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin?.pluginId]);

  if (loading) {
    return (
      <UIPage>
        <UISkeleton active avatar lines={6} />
      </UIPage>
    );
  }

  if (!plugin) {
    return (
      <UIPage>
        <UIPageHeader title={t('plugins.detail.notFoundTitle', undefined, 'Plugin Not Found')} />
        <UIEmptyState description={t('plugins.detail.notFoundDesc', undefined, 'Plugin not found in registry')} />
        <div style={{ textAlign: 'center', marginTop: 24 }}>
          <UIButton variant="primary" onClick={() => navigate('/marketplace')}>
            {t('plugins.detail.backToPlugins', undefined, 'Back to Plugins')}
          </UIButton>
        </div>
      </UIPage>
    );
  }

  const { manifest } = plugin;
  const display = manifest.display;
  const localizedDisplay = locale !== 'en' ? manifestI18n[plugin.pluginId]?.manifest?.display : undefined;

  const cliCommands = manifest.cli?.commands || [];
  const restRoutes = manifest.rest?.routes || [];
  const workflowHandlers = manifest.workflows?.handlers || [];
  const jobs = manifest.jobs?.handlers || [];
  const permissions = manifest.permissions;
  const hasCapabilities = cliCommands.length > 0 || restRoutes.length > 0 || workflowHandlers.length > 0 || jobs.length > 0;
  const displayName = localizedDisplay?.name || display?.name || manifest.id;
  const displayDescription = localizedDisplay?.description || display?.description;
  const mergedInstalled = new Map<string, MarketplaceInstalledPackage>();
  for (const entry of installedPlatformPlugins ?? []) {
    mergedInstalled.set(entry.id, entry);
  }
  for (const entry of installedProjectPlugins ?? []) {
    mergedInstalled.set(entry.id, entry);
  }
  const installedEntry = mergedInstalled.get(plugin.pluginId);
  const installed = Boolean(installedEntry);
  const installedPath = `/marketplace/installed/plugin/${encodeURIComponent(plugin.pluginId)}${search}`;
  const page = installedEntry?.enabled
    ? registry.plugins.find((entry) => entry.pluginId === plugin.pluginId)?.pages.find((entry) => !entry.route.includes(':'))
    : undefined;

  const tabItems: UITabItem[] = [
    {
      key: 'overview',
      label: t('plugins.common.overview', undefined, 'Overview'),
      children: (
        <OverviewTab
          plugin={plugin}
          readmeContent={readmeContent}
          readmeLoading={readmeLoading}
          readmeError={readmeError}
          installed={installed}
          onOpenRawManifest={() => setManifestDrawerOpen(true)}
          onNavigateTab={(nextTab) => navigate({
            pathname: `/marketplace/${encodeURIComponent(pluginId)}/${nextTab}`,
            search,
          })}
        />
      ),
    },
    ...(hasCapabilities ? [{
      key: 'capabilities',
      label: t('plugins.common.capabilities', undefined, 'Capabilities'),
      children: (
        <CapabilitiesTab
          cliCommands={cliCommands}
          restRoutes={restRoutes}
          workflowHandlers={workflowHandlers}
          jobs={jobs}
          restBasePath={manifest.rest?.basePath}
          apiBasePath={apiBasePath}
        />
      ),
    }] : []),
    ...(permissions ? [{
      key: 'permissions',
      label: t('plugins.common.permissions', undefined, 'Permissions'),
      children: <PermissionsView permissions={permissions} />,
    }] : []),
    {
      key: 'changelog',
      label: t('plugins.common.changelog', undefined, 'Changelog'),
      children: (
        <ChangelogTab
          content={changelogQuery.data ?? null}
          loading={changelogQuery.isLoading}
          error={changelogQuery.error instanceof Error ? changelogQuery.error.message : null}
          onRetry={() => { void changelogQuery.refetch(); }}
        />
      ),
    },
  ];

  const handleAskAI = async (question: string) => {
    if (!pluginId) {
      throw new Error(t('plugins.detail.pluginIdRequired', undefined, 'Plugin ID is required'));
    }
    return pluginsSource.askAboutPlugin(pluginId, { question });
  };

  return (
    <UIPage className={styles.page}>
      <UIPageHeader
        title={displayName}
        description={displayDescription}
        actions={
          <>
            {installed ? (
              <>
                {page && <UIButton variant="primary" onClick={() => navigate(page.route)}>{t('plugins.common.open', undefined, 'Open')}</UIButton>}
                <UIButton variant={page ? 'default' : 'primary'} onClick={() => navigate(installedPath)}>{t('plugins.common.manage', undefined, 'Manage')}</UIButton>
              </>
            ) : inventoryError ? (
              <UIButton onClick={() => { void refetch(); }}>{t('plugins.detail.retryInventory', undefined, 'Retry inventory')}</UIButton>
            ) : (
              <UIButton
                variant="primary"
                disabled={!canInstall || !projectId || installedPluginsLoading}
                onClick={() => setInstallRequest({
                  kind: 'plugin',
                  identity: plugin.pluginId,
                  name: displayName,
                  version: manifest.version,
                  permissions: permissionLabels(permissions),
                  ...(installed ? { previousPermissions: [] } : {}),
                  source: 'gateway',
                })}
              >
                {installed
                  ? t('plugins.detail.updateName', { name: displayName }, 'Update {name}')
                  : t('plugins.detail.installName', { name: displayName }, 'Install {name}')}
              </UIButton>
            )}
            <UIButton
              icon={<UIIcon name="QuestionCircleOutlined" />}
              onClick={() => setAiModalOpen(true)}
            >
              {t('plugins.common.aiAssistant', undefined, 'AI Assistant')}
            </UIButton>
          </>
        }
        tabs={
          <UITabs
            items={tabItems}
            activeKey={tab && tabItems.some(item => item.key === tab) ? tab : 'overview'}
            onChange={key => navigate({
              pathname: `/marketplace/${encodeURIComponent(pluginId)}${key === 'overview' ? '' : '/' + key}`,
              search,
            })}
          />
        }
      />
      <MarketplaceBackLink />
      {installRequest && <MarketplaceInstallDialog request={installRequest} onClose={() => setInstallRequest(null)} />}

      <RawManifestDrawer
        open={manifestDrawerOpen}
        onClose={() => setManifestDrawerOpen(false)}
        pluginRoot={plugin.pluginRoot}
        manifest={manifest}
      />

      <PluginAIAssistantModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        pluginId={pluginId}
        pluginName={displayName}
        onAsk={handleAskAI}
      />
    </UIPage>
  );
}
