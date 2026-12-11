import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  UISkeleton,
  UIButton,
  UITabs,
  type UITabItem,
  UIEmptyState,
  UIIcon,
  UIPage,
  UIPageHeader,
  UIAlert,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { useInstallProjectPlugin, useProjectPlugins, useProjects } from '@kb-labs/studio-data-client';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { ProjectContextSelector } from '@/components/project-context-selector';
import { useProjectContext } from '@/providers/project-context-provider';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';
import { PluginStatusStrip } from '../components/plugin-detail/plugin-status-strip';
import { OverviewTab } from '../components/plugin-detail/overview-tab';
import { CapabilitiesTab } from '../components/plugin-detail/capabilities-tab';
import { PermissionsView } from '../components/plugin-detail/permissions-view';
import { ChangelogTab } from '../components/plugin-detail/changelog-tab';
import { RawManifestDrawer } from '../components/plugin-detail/raw-manifest-drawer';

export function PluginDetailPage() {
  const { pluginId: encodedPluginId } = useParams<{ pluginId: string }>();
  const navigate = useNavigate();
  const { plugins: pluginsSource, projectPlugins, projects } = useDataSources();
  const { projectId } = useProjectContext();
  const { data: registeredProjects } = useProjects(projects);
  const { data: installedPlugins, isLoading: installedPluginsLoading } = useProjectPlugins(projectPlugins, projectId);
  const installProjectPlugin = useInstallProjectPlugin(projectPlugins, projectId);
  const [loading, setLoading] = useState(true);
  const [plugin, setPlugin] = useState<PluginManifestEntry | null>(null);
  const [apiBasePath, setApiBasePath] = useState<string>('');
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [manifestDrawerOpen, setManifestDrawerOpen] = useState(false);
  const [installPending, setInstallPending] = useState(false);
  const [installError, setInstallError] = useState<{ message: string; hint?: string } | null>(null);
  const [installStatus, setInstallStatus] = useState<string | null>(null);

  // README state — loaded eagerly, Overview is the default tab
  const [readmeContent, setReadmeContent] = useState<string | null>(null);
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState<string | null>(null);
  const [readmeLoaded, setReadmeLoaded] = useState(false);

  // Changelog state
  const [changelogContent, setChangelogContent] = useState<string | null>(null);
  const [changelogLoading, setChangelogLoading] = useState(false);
  const [changelogError, setChangelogError] = useState<string | null>(null);
  const [changelogLoaded, setChangelogLoaded] = useState(false);
  const [hasChangelog, setHasChangelog] = useState<boolean | null>(null);

  const pluginId = encodedPluginId ? decodeURIComponent(encodedPluginId) : '';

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

  // Probe for changelog on mount — determines whether to show the tab
  useEffect(() => {
    if (!plugin || changelogLoaded || changelogLoading) return;
    setChangelogLoading(true);
    pluginsSource.getPluginChangelog(plugin.pluginId)
      .then((content) => {
        setChangelogContent(content);
        setHasChangelog(content !== null);
      })
      .catch((err) => {
        console.error('Failed to load changelog:', err);
        setChangelogError(err instanceof Error ? err.message : 'Failed to load Changelog');
        setHasChangelog(false);
      })
      .finally(() => {
        setChangelogLoaded(true);
        setChangelogLoading(false);
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plugin?.pluginId]);

  // Load README on mount alongside the changelog probe — Overview is the default tab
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

  const handleInstall = async () => {
    if (!projectId || !plugin || installPending || installed) return;
    const projectName = registeredProjects?.find((entry) => entry.id === projectId)?.name ?? projectId;
    // Plugin manifest metadata versions can differ from the package release version.
    // Let Marketplace resolve the current release and pin that resolved package version.
    const spec = plugin.pluginId;
    setInstallPending(true);
    setInstallError(null);
    setInstallStatus(null);
    try {
      await installProjectPlugin.mutateAsync(spec);
      setInstallStatus(`Installed ${displayName} for ${projectName}`);
    } catch (error) {
      const message = error instanceof KBError
        ? error.message
        : `Could not install ${displayName}.`;
      const hint = error instanceof KBError ? error.hint : undefined;
      setInstallError({ message, ...(hint ? { hint } : {}) });
    } finally {
      setInstallPending(false);
    }
  };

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
    ...(hasChangelog ? [{
      key: 'changelog',
      label: 'Changelog',
      children: (
        <ChangelogTab
          content={changelogContent}
          loading={changelogLoading}
          error={changelogError}
        />
      ),
    }] : []),
  ];

  const handleAskAI = async (question: string) => {
    if (!pluginId) {
      throw new Error('Plugin ID is required');
    }
    return pluginsSource.askAboutPlugin(pluginId, { question });
  };

  return (
    <UIPage>
      <UIPageHeader
        title={display?.name || manifest.id}
        description={display?.description}
        icon={display?.icon}
        breadcrumbs={[
          { title: 'Home', href: '/' },
          { title: 'Marketplace', href: '/marketplace' },
          { title: display?.name || manifest.id },
        ]}
        actions={
          <>
            <ProjectContextSelector ariaLabel="Project" />
            <UIButton
              variant="primary"
              loading={installPending}
              disabled={!projectId || installedPluginsLoading || installed}
              onClick={handleInstall}
            >
              {installed ? `${displayName} Installed` : `Install ${displayName}`}
            </UIButton>
            <UIButton
              icon={<UIIcon name="CodeOutlined" />}
              onClick={() => setManifestDrawerOpen(true)}
              variant="text"
            >
              View Raw JSON
            </UIButton>
            <UIButton
              icon={<UIIcon name="QuestionCircleOutlined" />}
              onClick={() => setAiModalOpen(true)}
              variant="primary"
            >
              AI Assistant
            </UIButton>
          </>
        }
        tabs={
          <UITabs
            items={tabItems}
            syncUrl={{ mode: 'path', basePath: `/marketplace/${encodeURIComponent(pluginId)}` }}
          />
        }
      >
        <PluginStatusStrip plugin={plugin} />
      </UIPageHeader>

      {installStatus && <div role="status" style={{ marginBottom: 16 }}>{installStatus}</div>}
      {installError && (
        <UIAlert
          variant="error"
          message={installError.message}
          description={installError.hint}
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}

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
