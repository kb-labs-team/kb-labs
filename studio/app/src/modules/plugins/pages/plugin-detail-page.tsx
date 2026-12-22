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
import { useProjectPlugins } from '@kb-labs/studio-data-client';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { MarketplaceBackLink, permissionLabels } from '../components/marketplace-detail-helpers';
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
  const { pluginId: encodedPluginId, tab } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const { plugins: pluginsSource, projectPlugins } = useDataSources();
  const { projectId } = useProjectContext();
  const { registry } = useRegistryV2();
  const canInstall = canManagePackage(useAuth(), 'plugin');
  const { data: installedPlugins, isLoading: installedPluginsLoading, isError: inventoryError, refetch } = useProjectPlugins(projectPlugins, projectId);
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
  useMarketplaceVisit(visitedPlugin?.manifest.display?.name || visitedPlugin?.manifest.id,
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
        setReadmeError(err instanceof Error ? err.message : 'Failed to load README');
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
        <UIPageHeader title="Plugin Not Found" />
        <UIEmptyState description="Plugin not found in registry" />
        <div style={{ textAlign: 'center', marginTop: 24 }}>
          <UIButton variant="primary" onClick={() => navigate('/marketplace')}>
            Back to Plugins
          </UIButton>
        </div>
      </UIPage>
    );
  }

  const { manifest } = plugin;
  const display = manifest.display;

  const cliCommands = manifest.cli?.commands || [];
  const restRoutes = manifest.rest?.routes || [];
  const workflowHandlers = manifest.workflows?.handlers || [];
  const jobs = manifest.jobs?.handlers || [];
  const permissions = manifest.permissions;
  const hasCapabilities = cliCommands.length > 0 || restRoutes.length > 0 || workflowHandlers.length > 0 || jobs.length > 0;
  const displayName = display?.name || manifest.id;
  const installed = installedPlugins?.some((entry) => entry.id === plugin.pluginId) ?? false;

  const installedEntry = installedPlugins?.find((entry) => entry.id === plugin.pluginId);
  const page = installedEntry?.enabled
    ? registry.plugins.find((entry) => entry.pluginId === plugin.pluginId)?.pages.find((entry) => !entry.route.includes(':'))
    : undefined;

  const tabItems: UITabItem[] = [
    {
      key: 'overview',
      label: 'Overview',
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
      label: 'Capabilities',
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
      label: 'Permissions',
      children: <PermissionsView permissions={permissions} />,
    }] : []),
    {
      key: 'changelog',
      label: 'Changelog',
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
      throw new Error('Plugin ID is required');
    }
    return pluginsSource.askAboutPlugin(pluginId, { question });
  };

  return (
    <UIPage className={styles.page}>
      <UIPageHeader
        title={display?.name || manifest.id}
        description={display?.description}
        actions={
          <>
            {inventoryError ? (
              <UIButton onClick={() => { void refetch(); }}>Retry inventory</UIButton>
            ) : page ? (
              <UIButton variant="primary" onClick={() => navigate(page.route)}>Open</UIButton>
            ) : !installed ? (
              <UIButton
                variant="primary"
                disabled={!canInstall || !projectId || installedPluginsLoading}
                onClick={() => setInstallRequest({
                  kind: 'plugin',
                  identity: plugin.pluginId,
                  name: displayName,
                  version: manifest.version,
                  permissions: permissionLabels(permissions),
                  source: 'gateway',
                })}
              >
                {`Install ${displayName}`}
              </UIButton>
            ) : null}
            <UIButton
              icon={<UIIcon name="QuestionCircleOutlined" />}
              onClick={() => setAiModalOpen(true)}
            >
              AI Assistant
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
        pluginName={display?.name || manifest.id}
        onAsk={handleAskAI}
      />
    </UIPage>
  );
}
