import { useState } from 'react';
import styles from '../components/marketplace-detail.module.css';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UICard, UIEmptyState, UIIcon, UIMessage, UIPage, UIPageHeader, UISkeleton, UISwitch, UITabs } from '@kb-labs/studio-ui-kit';
import { useProjectPlugins } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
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
  const { locale, t } = useLocale();
  const { kind, packageId = '' } = useParams();
  const navigate = useNavigate();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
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
  const localizedDisplay = kind === 'plugin' && locale !== 'en'
    ? manifestI18n[packageId]?.manifest?.display
    : undefined;
  useMarketplaceVisit(entry ? localizedDisplay?.name || manifestEntry?.manifest.display?.name || entry.id : undefined,
    entry ? kind + ':' + entry.id : undefined, manifestEntry?.manifest.display?.icon
      ?? registry.plugins.find(item => item.pluginId === entry?.id)?.menus?.find(menu => !menu.parentId)?.icon);
  const loading = kind === 'plugin' ? plugins.isLoading : adapters.isLoading;
  const failed = kind === 'plugin' ? plugins.isError : adapters.isError;
  if (loading) return <UIPage className={styles.page}><UISkeleton active avatar lines={5} /></UIPage>;
  if (failed || !entry) return <UIPage className={styles.page}>
    <UIEmptyState
      title={failed ? t('plugins.detail.installedUnavailable', undefined, 'Installed inventory unavailable') : t('plugins.detail.packageNotFound', undefined, 'Package not found')}
      description={failed ? t('plugins.detail.tryLoadingAgain', undefined, 'Try loading the inventory again.') : t('plugins.detail.packageNotFoundDesc', undefined, 'This package is not installed in the selected scope.')}
    />
    {failed && <UIButton onClick={() => { void (kind === 'plugin' ? plugins.refetch() : adapters.refetch()); }}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>}
    <MarketplaceBackLink />
  </UIPage>;

  const manifest = manifestEntry?.manifest;
  const originalName = manifest?.display?.name ?? packageId;
  const name = localizedDisplay?.name || originalName;
  const description = localizedDisplay?.description || manifest?.display?.description;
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
      UIMessage.success(
        enabled
          ? t('plugins.installed.enabledToast', { id: name }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: name }, 'Disabled {id}'),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t('plugins.installed.updateErrorShort', undefined, 'Could not update the plugin.'));
    } finally { setChanging(false); }
  };
  const capabilities = manifest && [
    ...(manifest.cli?.commands ?? []), ...(manifest.rest?.routes ?? []),
    ...(manifest.workflows?.handlers ?? []), ...(manifest.jobs?.handlers ?? []),
  ].length > 0;
  return <UIPage className={styles.page}>
    <MarketplaceBackLink />
    <UIPageHeader title={name} description={description}
      actions={<>
        {page && <UIButton variant="primary" onClick={() => navigate(page.route)}>{t('plugins.common.open', undefined, 'Open')}</UIButton>}
        {mutable && <UIButton danger onClick={() => setRemoving(true)}>{t('plugins.common.remove', undefined, 'Remove')}</UIButton>}
        {manifestEntry && <UIButton icon={<UIIcon name="QuestionCircleOutlined" />} onClick={() => setAiOpen(true)}>{t('plugins.common.aiAssistant', undefined, 'AI Assistant')}</UIButton>}
      </>}
      tabs={<UITabs activeKey={activeTab} onChange={setActiveTab} items={[
        { key: 'overview', label: t('plugins.common.overview', undefined, 'Overview'), children: <MarketplacePackageOverview
          facts={[
            { label: t('plugins.detail.packageIdentity', undefined, 'Package identity'), value: <code>{entry.id}</code> },
            { label: !entry.version && manifest?.version ? t('plugins.detail.manifestVersion', undefined, 'Manifest version') : t('plugins.common.version', undefined, 'Version'), value: entry.version || manifest?.version || t('plugins.common.unavailable', undefined, 'Unavailable') },
            { label: t('plugins.common.source', undefined, 'Source'), value: entry.source || t('plugins.common.unavailable', undefined, 'Unavailable') },
            { label: t('plugins.common.scope', undefined, 'Scope'), value: entry.scope === 'platform' ? t('plugins.scope.platform', undefined, 'Platform') : t('plugins.scope.selectedProject', undefined, 'Selected project') },
            ...(manifest?.display?.author ? [{ label: t('plugins.common.publisher', undefined, 'Publisher'), value: manifest.display.author }] : []),
            ...(entry.provides?.length ? [{ label: t('plugins.detail.provides', undefined, 'Provides'), value: entry.provides.join(', ') }] : []),
          ]}
          footer={manifestEntry ? (
            <UIButton
              variant="text"
              size="small"
              icon={<UIIcon name="CodeOutlined" size="sm" />}
              onClick={() => setRawOpen(true)}
              style={{ paddingInline: 0, color: 'var(--text-secondary)' }}
            >
              {t('plugins.detail.viewManifestJson', undefined, 'View manifest JSON')}
            </UIButton>
          ) : undefined}
        >
          {kind === 'plugin' && <PluginMarkdownContent plain stripHeader={{ title: originalName, id: entry.id }} content={readme.data ?? null} loading={readme.isLoading && !!manifestEntry} error={readme.error?.message ?? null} emptyText={t('plugins.detail.noReadme', undefined, 'No README supplied.')} />}
        </MarketplacePackageOverview> },
        { key: 'permissions', label: t('plugins.common.permissions', undefined, 'Permissions'), children: manifest?.permissions
          ? <PermissionsView permissions={manifest.permissions} />
          : <UICard>{permissionLabels(manifest?.permissions).join(', ') || t('plugins.detail.noPermissionInfo', undefined, 'No permission information supplied.')}</UICard> },
        ...(capabilities && manifest ? [{ key: 'capabilities', label: t('plugins.common.capabilities', undefined, 'Capabilities'), children: <CapabilitiesTab
          cliCommands={manifest.cli?.commands ?? []} restRoutes={manifest.rest?.routes ?? []}
          workflowHandlers={manifest.workflows?.handlers ?? []} jobs={manifest.jobs?.handlers ?? []}
          restBasePath={manifest.rest?.basePath} /> }] : []),
        ...(manifestEntry ? [{
          key: 'changelog',
          label: t('plugins.common.changelog', undefined, 'Changelog'),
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
      {mutable && <p style={{ margin: 0 }}><label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)' }}>{t('plugins.common.enabled', undefined, 'Enabled')} <UISwitch checked={entry.enabled} loading={changing} onChange={(value) => { void toggle(value); }} /></label></p>}
    </UIPageHeader>
    {manifestEntry && <>
      <RawManifestDrawer open={rawOpen} onClose={() => setRawOpen(false)} pluginRoot={manifestEntry.pluginRoot} manifest={manifestEntry.manifest} />
      <PluginAIAssistantModal open={aiOpen} onClose={() => setAiOpen(false)} pluginId={packageId} pluginName={name}
        onAsk={(question) => sources.plugins.askAboutPlugin(packageId, { question })} />
    </>}
    {removing && <MarketplaceRemovalDialog request={{ identity: packageId, name }} onClose={() => setRemoving(false)} />}
  </UIPage>;
}
