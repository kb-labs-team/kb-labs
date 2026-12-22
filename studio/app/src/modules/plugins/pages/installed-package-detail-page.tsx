import { useState } from 'react';
import styles from '../components/marketplace-detail.module.css';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UICard, UIEmptyState, UIIcon, UIMessage, UIPage, UIPageHeader, UISkeleton, UISwitch, UITabs } from '@kb-labs/studio-ui-kit';
import { useProjectPlugins } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { MarketplaceBackLink, MarketplacePackageOverview, permissionLabels } from '../components/marketplace-detail-helpers';
import { MarketplaceRemovalDialog } from '../components/marketplace-removal-dialog';
import { runMarketplaceOperation } from '../components/marketplace-operation';
import { PluginMarkdownContent } from '../components/plugin-detail/plugin-markdown-content';
import { ChangelogTab } from '../components/plugin-detail/changelog-tab';
import { PermissionsView } from '../components/plugin-detail/permissions-view';
import { CapabilitiesTab } from '../components/plugin-detail/capabilities-tab';
import { RawManifestDrawer } from '../components/plugin-detail/raw-manifest-drawer';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';

export function InstalledPackageDetailPage() {
  const { kind, packageId = '' } = useParams();
  const navigate = useNavigate();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const { registry } = useRegistryV2();
  const canWritePlugin = canManagePackage(useAuth(), 'plugin');
  const queryClient = useQueryClient();
  const plugins = useProjectPlugins(sources.projectPlugins, kind === 'plugin' ? projectId : null);
  const adapters = useQuery({
    queryKey: ['marketplace', 'inventory', 'platform', 'adapters'],
    queryFn: () => sources.marketplaceInventory.listPlatformAdapters(),
    enabled: kind === 'adapter',
  });
  const manifests = useQuery({
    queryKey: ['plugins', 'registry'],
    queryFn: () => sources.plugins.getPlugins(),
    enabled: kind === 'plugin',
  });
  const manifestEntry = manifests.data?.manifests.find((entry) => entry.pluginId === packageId);
  const readme = useQuery({
    queryKey: ['marketplace', 'readme', packageId],
    queryFn: () => sources.plugins.getPluginReadme(packageId),
    enabled: !!manifestEntry,
  });
  const [activeTab, setActiveTab] = useState('overview');
  const changelog = useQuery({
    queryKey: ['marketplace', 'changelog', packageId],
    queryFn: () => sources.plugins.getPluginChangelog(packageId),
    enabled: !!manifestEntry && activeTab === 'changelog',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [rawOpen, setRawOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entry = kind === 'plugin' ? plugins.data?.find((item) => item.id === packageId)
    : kind === 'adapter' ? adapters.data?.find((item) => item.id === packageId) : undefined;
  useMarketplaceVisit(entry ? manifestEntry?.manifest.display?.name || entry.id : undefined,
    entry ? kind + ':' + entry.id : undefined, manifestEntry?.manifest.display?.icon
      ?? registry.plugins.find(item => item.pluginId === entry?.id)?.menus?.find(menu => !menu.parentId)?.icon);
  const loading = kind === 'plugin' ? plugins.isLoading : adapters.isLoading;
  const failed = kind === 'plugin' ? plugins.isError : adapters.isError;
  if (loading) return <UIPage className={styles.page}><UISkeleton active avatar lines={5} /></UIPage>;
  if (failed || !entry) return <UIPage className={styles.page}>
    <UIEmptyState title={failed ? 'Installed inventory unavailable' : 'Package not found'} description={failed ? 'Try loading the inventory again.' : 'This package is not installed in the selected scope.'} />
    {failed && <UIButton onClick={() => { void (kind === 'plugin' ? plugins.refetch() : adapters.refetch()); }}>Retry</UIButton>}
    <MarketplaceBackLink />
  </UIPage>;

  const manifest = manifestEntry?.manifest;
  const name = manifest?.display?.name ?? packageId;
  const page = kind === 'plugin' && entry.enabled
    ? registry.plugins.find((item) => item.pluginId === packageId)?.pages.find((item) => !item.route.includes(':'))
    : undefined;
  const mutable = kind === 'plugin' && entry.scope === 'project' && !!projectId && canWritePlugin;
  const toggle = async (enabled: boolean) => {
    if (!mutable || !projectId || changing) return;
    const target = projectId;
    setChanging(true);
    setError(null);
    try {
      await runMarketplaceOperation(`enable:${target}:${packageId}:${enabled}`,
        () => enabled ? sources.projectPlugins.enablePlugin(target, packageId) : sources.projectPlugins.disablePlugin(target, packageId),
        () => {
          void queryClient.invalidateQueries({ queryKey: ['projectPlugins', target] });
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        });
      UIMessage.success(`${enabled ? 'Enabled' : 'Disabled'} ${name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the plugin.');
    } finally { setChanging(false); }
  };
  const capabilities = manifest && [
    ...(manifest.cli?.commands ?? []), ...(manifest.rest?.routes ?? []),
    ...(manifest.workflows?.handlers ?? []), ...(manifest.jobs?.handlers ?? []),
  ].length > 0;
  return <UIPage className={styles.page}>
    <MarketplaceBackLink />
    <UIPageHeader title={name} description={manifest?.display?.description}
      actions={<>
        {page && <UIButton variant="primary" onClick={() => navigate(page.route)}>Open</UIButton>}
        {mutable && <UIButton danger onClick={() => setRemoving(true)}>Remove</UIButton>}
        {manifestEntry && <UIButton icon={<UIIcon name="QuestionCircleOutlined" />} onClick={() => setAiOpen(true)}>AI Assistant</UIButton>}
      </>}
      tabs={<UITabs activeKey={activeTab} onChange={setActiveTab} items={[
        { key: 'overview', label: 'Overview', children: <MarketplacePackageOverview
          facts={[
            { label: 'Package identity', value: <code>{entry.id}</code> },
            { label: !entry.version && manifest?.version ? 'Manifest version' : 'Version', value: entry.version || manifest?.version || 'Unavailable' },
            { label: 'Source', value: entry.source || 'Unavailable' },
            { label: 'Scope', value: entry.scope === 'platform' ? 'Platform' : 'Selected project' },
            ...(manifest?.display?.author ? [{ label: 'Publisher', value: manifest.display.author }] : []),
            ...(entry.provides?.length ? [{ label: 'Provides', value: entry.provides.join(', ') }] : []),
          ]}
          footer={manifestEntry ? (
            <UIButton
              variant="text"
              size="small"
              icon={<UIIcon name="CodeOutlined" size="sm" />}
              onClick={() => setRawOpen(true)}
              style={{ paddingInline: 0, color: 'var(--text-secondary)' }}
            >
              View manifest JSON
            </UIButton>
          ) : undefined}
        >
          {kind === 'plugin' && <PluginMarkdownContent plain stripHeader={{ title: name, id: entry.id }} content={readme.data ?? null} loading={readme.isLoading && !!manifestEntry} error={readme.error?.message ?? null} emptyText="No README supplied." />}
        </MarketplacePackageOverview> },
        { key: 'permissions', label: 'Permissions', children: manifest?.permissions
          ? <PermissionsView permissions={manifest.permissions} />
          : <UICard>{permissionLabels(manifest?.permissions).join(', ') || 'No permission information supplied.'}</UICard> },
        ...(capabilities && manifest ? [{ key: 'capabilities', label: 'Capabilities', children: <CapabilitiesTab
          cliCommands={manifest.cli?.commands ?? []} restRoutes={manifest.rest?.routes ?? []}
          workflowHandlers={manifest.workflows?.handlers ?? []} jobs={manifest.jobs?.handlers ?? []}
          restBasePath={manifest.rest?.basePath} /> }] : []),
        ...(manifestEntry ? [{
          key: 'changelog',
          label: 'Changelog',
          children: (
            <ChangelogTab
              content={changelog.data ?? null}
              loading={changelog.isLoading}
              error={changelog.error instanceof Error ? changelog.error.message : null}
              onRetry={() => { void changelog.refetch(); }}
            />
          ),
        }] : []),
      ]} />}>
      {error && <UIAlert variant="error" message={error} showIcon />}
      {mutable && <p style={{ margin: 0 }}><label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)' }}>Enabled <UISwitch checked={entry.enabled} loading={changing} onChange={(value) => { void toggle(value); }} /></label></p>}
    </UIPageHeader>
    {manifestEntry && <>
      <RawManifestDrawer open={rawOpen} onClose={() => setRawOpen(false)} pluginRoot={manifestEntry.pluginRoot} manifest={manifestEntry.manifest} />
      <PluginAIAssistantModal open={aiOpen} onClose={() => setAiOpen(false)} pluginId={packageId} pluginName={name}
        onAsk={(question) => sources.plugins.askAboutPlugin(packageId, { question })} />
    </>}
    {removing && <MarketplaceRemovalDialog request={{ identity: packageId, name }} onClose={() => setRemoving(false)} />}
  </UIPage>;
}
