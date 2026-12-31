import { useState } from 'react';
import styles from '../components/marketplace-detail.module.css';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UICard, UIEmptyState, UIIcon, UIMessage, UIPage, UIPageHeader, UISkeletonDetail, UISwitch, UITable, UITabs, UITag } from '@kb-labs/studio-ui-kit';
import {
  usePlatformAdapters,
  usePlatformPlugins,
  useProjectPlugins,
  useSetPlatformPackageEnabled,
  type MarketplaceInstalledPackage,
} from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useProjectContext } from '@/providers/project-context-provider';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { MarketplaceBackLink, MarketplacePackageOverview, permissionLabels } from '../components/marketplace-detail-helpers';
import { MarketplaceRemovalDialog } from '../components/marketplace-removal-dialog';
import { PackageVersionsTab } from '../components/package-versions-tab';
import { runMarketplaceOperation } from '../components/marketplace-operation';
import { PluginMarkdownContent } from '../components/plugin-detail/plugin-markdown-content';
import { ChangelogTab } from '../components/plugin-detail/changelog-tab';
import { PermissionsView } from '../components/plugin-detail/permissions-view';
import { CapabilitiesTab } from '../components/plugin-detail/capabilities-tab';
import { RawManifestDrawer } from '../components/plugin-detail/raw-manifest-drawer';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';
import { SharePluginModal } from '../components/share-plugin-modal';
import { useAuth } from '@/auth/auth-provider';
import {
  canOpenPluginSettings,
  resolveEffectivePluginSettingsMeta,
  resolvePluginSettingsTarget,
} from '../utils/plugin-settings-navigation';
import { canManageInstalledPackage } from '../model/marketplace-access';
import { formatAdapterSlotLabel, getAdapterDisplayName, type PackageKind } from '../model/marketplace-catalog';

export function InstalledPackageDetailPage() {
  const { locale, t } = useLocale();
  const { kind, packageId = '' } = useParams();
  const navigate = useNavigate();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { registry } = useRegistryV2();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const isPlugin = kind === 'plugin';
  const isAdapter = kind === 'adapter';
  const projectPlugins = useProjectPlugins(sources.projectPlugins, isPlugin ? projectId : null);
  const platformPlugins = usePlatformPlugins(sources.marketplaceInventory, { enabled: isPlugin });
  const adapters = usePlatformAdapters(sources.marketplaceInventory, { enabled: isAdapter });
  const setPlatformEnabled = useSetPlatformPackageEnabled(sources.marketplaceInventory);
  const manifests = useQuery({
    queryKey: ['plugins', 'registry'],
    queryFn: () => sources.plugins.getPlugins(),
    enabled: isPlugin,
  });
  const manifestEntry = manifests.data?.manifests.find((entry) => entry.pluginId === packageId);
  const readme = useQuery({
    queryKey: ['marketplace', 'readme', packageId],
    queryFn: () => sources.plugins.getPluginReadme(packageId),
    enabled: !!manifestEntry,
  });
  const [activeTab, setActiveTab] = useState('overview');
  const directAddress = (() => {
    if (packageId.startsWith('@') && packageId.includes('/')) {
      const [scopePart, ...rest] = packageId.slice(1).split('/');
      const namePart = rest.join('/');
      if (scopePart && namePart) {
        return { handle: scopePart, name: namePart };
      }
    }
    return null;
  })();
  const registryCatalogList = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', 'installed-lookup', packageId],
    queryFn: () => sources.marketplaceRegistry.listPackages(packageId),
    enabled: Boolean(packageId) && activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const registrySummary = registryCatalogList.data?.find(
    (item) => (item.identity ?? item.fullName) === packageId,
  );
  const effectiveHandle = registrySummary?.handle ?? directAddress?.handle ?? '';
  const effectiveName = registrySummary?.name ?? directAddress?.name ?? '';
  const registryDetail = useQuery({
    queryKey: ['marketplace', 'registry', effectiveHandle, effectiveName],
    queryFn: () => sources.marketplaceRegistry.getPackage(effectiveHandle, effectiveName),
    enabled: Boolean(effectiveHandle && effectiveName) && activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const registryTrust = useQuery({
    queryKey: ['marketplace', 'registry', 'status'],
    queryFn: () => sources.marketplaceRegistry.getStatus(),
    enabled: activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const changelog = useQuery({
    queryKey: ['marketplace', 'changelog', packageId],
    queryFn: () => sources.plugins.getPluginChangelog(packageId),
    enabled: !!manifestEntry && activeTab === 'changelog',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [rawOpen, setRawOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mergedPlugins = new Map<string, MarketplaceInstalledPackage>();
  for (const item of platformPlugins.data ?? []) {
    mergedPlugins.set(item.id, item);
  }
  for (const item of projectPlugins.data ?? []) {
    mergedPlugins.set(item.id, item);
  }
  const entry = isPlugin
    ? mergedPlugins.get(packageId)
    : isAdapter
      ? adapters.data?.find((item) => item.id === packageId)
      : undefined;

  const localizedDisplay = isPlugin && locale !== 'en'
    ? manifestI18n[packageId]?.manifest?.display
    : undefined;
  const visitedName = entry
    ? (isAdapter
      ? getAdapterDisplayName(entry)
      : localizedDisplay?.name || manifestEntry?.manifest.display?.name || entry.id)
    : undefined;
  useMarketplaceVisit(
    visitedName,
    entry ? kind + ':' + entry.id : undefined,
    manifestEntry?.manifest.display?.icon
      ?? registry.plugins.find(item => item.pluginId === entry?.id)?.menus?.find(menu => !menu.parentId)?.icon,
  );

  const loading = isPlugin
    ? !entry && ((Boolean(projectId) && projectPlugins.isLoading) || platformPlugins.isLoading)
    : adapters.isLoading;
  const failed = isPlugin
    ? !entry && ((Boolean(projectId) && projectPlugins.isError) || platformPlugins.isError)
    : adapters.isError;
  if (loading) return <UIPage className={styles.page}><UISkeletonDetail variant="page" /></UIPage>;
  if (failed || !entry) return <UIPage className={styles.page}>
    <UIEmptyState
      title={failed ? t('plugins.detail.installedUnavailable', undefined, 'Installed inventory unavailable') : t('plugins.detail.packageNotFound', undefined, 'Package not found')}
      description={failed ? t('plugins.detail.tryLoadingAgain', undefined, 'Try loading the inventory again.') : t('plugins.detail.packageNotFoundDesc', undefined, 'This package is not installed in the selected scope.')}
    />
    {failed && <UIButton onClick={() => {
      if (isPlugin) {
        if (projectId && projectPlugins.isError) void projectPlugins.refetch();
        if (platformPlugins.isError) void platformPlugins.refetch();
      } else {
        void adapters.refetch();
      }
    }}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>}
    <MarketplaceBackLink />
  </UIPage>;

  const packageKind: PackageKind = isAdapter ? 'adapter' : 'plugin';
  const manifest = manifestEntry?.manifest;
  const originalName = isAdapter ? getAdapterDisplayName(entry) : (manifest?.display?.name ?? packageId);
  const name = localizedDisplay?.name || originalName;
  const description = isAdapter
    ? entry.description
    : (localizedDisplay?.description || manifest?.display?.description);
  const page = isPlugin && entry.enabled
    ? registry.plugins.find((item) => item.pluginId === packageId)?.pages.find((item) => !item.route.includes(':'))
    : undefined;
  const isPlatform = entry.scope === 'platform' || isAdapter;
  const canWrite = canManageInstalledPackage(auth, packageKind, isPlatform ? 'platform' : 'project');
  const canToggle = canWrite && (isPlatform
    ? Boolean(sources.marketplaceInventory.enablePlatformPackage && sources.marketplaceInventory.disablePlatformPackage)
    : !!projectId);
  const canRemove = canWrite && (isPlatform
    ? Boolean(sources.marketplaceInventory.uninstallPlatformPackage)
    : !!projectId);

  const toggle = async (enabled: boolean) => {
    if (!canToggle || changing) return;
    const target = isPlatform ? 'platform' : projectId!;
    setChanging(true);
    setError(null);
    try {
      await runMarketplaceOperation(
        `enable:${target}:${packageId}:${enabled}`,
        () => isPlatform
          ? setPlatformEnabled.mutateAsync({ packageId, enabled })
          : enabled
            ? sources.projectPlugins.enablePlugin(target, packageId)
            : sources.projectPlugins.disablePlugin(target, packageId),
        () => {
          if (isPlatform) {
            void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
            void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
          } else {
            void queryClient.invalidateQueries({ queryKey: ['projectPlugins', target] });
          }
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      UIMessage.success(
        enabled
          ? t('plugins.installed.enabledToast', { id: name }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: name }, 'Disabled {id}'),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : (isAdapter
        ? t('plugins.installed.updateErrorAdapter', undefined, 'Could not update the adapter.')
        : t('plugins.installed.updateErrorShort', undefined, 'Could not update the plugin.')));
    } finally { setChanging(false); }
  };

  const capabilities = manifest && [
    ...(manifest.cli?.commands ?? []), ...(manifest.rest?.routes ?? []),
    ...(manifest.workflows?.handlers ?? []), ...(manifest.jobs?.handlers ?? []),
  ].length > 0;

  const adapterMeta = entry.adapterMeta;
  const adapterActiveSlots = adapterMeta?.activeSlots ?? [];
  const adapterTypeLabel = adapterMeta?.type === 'core'
    ? t('plugins.adapters.typeCore', undefined, 'Core')
    : adapterMeta?.type === 'extension'
      ? t('plugins.adapters.typeExtension', undefined, 'Extension')
      : adapterMeta?.type === 'proxy'
        ? t('plugins.adapters.typeProxy', undefined, 'Proxy')
        : adapterMeta?.type;
  const adapterCapabilities = adapterMeta?.capabilities
    ? Object.entries(adapterMeta.capabilities).filter(([, value]) => value === true).map(([key]) => key)
    : [];

  const facts = [
    { label: t('plugins.detail.packageIdentity', undefined, 'Package identity'), value: <code>{entry.id}</code> },
    { label: !entry.version && manifest?.version ? t('plugins.detail.manifestVersion', undefined, 'Manifest version') : t('plugins.common.version', undefined, 'Version'), value: entry.version || manifest?.version || t('plugins.common.unavailable', undefined, 'Unavailable') },
    { label: t('plugins.common.source', undefined, 'Source'), value: entry.source || t('plugins.common.unavailable', undefined, 'Unavailable') },
    { label: t('plugins.common.scope', undefined, 'Scope'), value: entry.scope === 'platform' ? t('plugins.scope.platform', undefined, 'Platform') : t('plugins.scope.selectedProject', undefined, 'Selected project') },
    ...((entry.author || manifest?.display?.author) ? [{ label: t('plugins.common.publisher', undefined, 'Publisher'), value: entry.author || manifest?.display?.author }] : []),
    ...(entry.license ? [{ label: t('plugins.common.license', undefined, 'License'), value: entry.license }] : []),
    ...(isAdapter && adapterTypeLabel ? [{ label: t('plugins.adapters.type', undefined, 'Adapter type'), value: adapterTypeLabel }] : []),
    ...(isAdapter && adapterMeta?.implements?.length ? [{ label: t('plugins.adapters.implements', undefined, 'Implements'), value: adapterMeta.implements.join(', ') }] : []),
    ...(entry.provides?.length ? [{ label: t('plugins.detail.provides', undefined, 'Provides'), value: entry.provides.join(', ') }] : []),
    ...(entry.integrity ? [{ label: t('plugins.common.integrity', undefined, 'Integrity'), value: <code>{entry.integrity}</code> }] : []),
  ];

  const adapterOverviewBody = isAdapter ? (
    <div className={styles.adapterOverview}>
      <p className={styles.adapterDescription}>
        {entry.description || t('plugins.adapters.noDescription', undefined, 'No adapter description provided.')}
      </p>

      <div className={styles.adapterSection}>
        <h3 className={styles.adapterSectionTitle}>{t('plugins.adapters.implements', undefined, 'Implements')}</h3>
        {adapterMeta?.implements?.length ? (
          <div className={styles.tagList}>
            {adapterMeta.implements.map((iface) => <UITag key={iface}><code>{iface}</code></UITag>)}
          </div>
        ) : (
          <p className={styles.mutedText}>{t('plugins.common.unavailable', undefined, 'Unavailable')}</p>
        )}
      </div>

      <div className={styles.adapterSection}>
        <h3 className={styles.adapterSectionTitle}>{t('plugins.adapters.activeSlots', undefined, 'Active slots')}</h3>
        {adapterActiveSlots.length > 0 ? (
          <div className={styles.tagList}>
            {adapterActiveSlots.map((slot) => (
              <UITag key={slot} variant="info">{formatAdapterSlotLabel(slot)}</UITag>
            ))}
          </div>
        ) : (
          <p className={styles.mutedText}>{t('plugins.adapters.noBoundSlots', undefined, 'Not bound to any active platform slot.')}</p>
        )}
      </div>

      {adapterCapabilities.length > 0 && (
        <div className={styles.adapterSection}>
          <h3 className={styles.adapterSectionTitle}>{t('plugins.adapters.capabilities', undefined, 'Capabilities')}</h3>
          <div className={styles.tagList}>
            {adapterCapabilities.map((cap) => <UITag key={cap}>{cap}</UITag>)}
          </div>
        </div>
      )}

      <div className={styles.adapterSection}>
        <h3 className={styles.adapterSectionTitle}>{t('plugins.adapters.configEnvTitle', undefined, 'Configuration & environment variables')}</h3>
        {adapterMeta?.configHints?.length ? (
          <div className={styles.configTableWrap}>
            <UITable
              className={styles.configTable}
              size="small"
              pagination={false}
              rowKey="key"
              dataSource={adapterMeta.configHints}
              columns={[
                {
                  key: 'key',
                  title: t('plugins.adapters.configKey', undefined, 'Option'),
                  dataIndex: 'key',
                  render: (value: string) => <code>{value}</code>,
                },
                {
                  key: 'env',
                  title: t('plugins.adapters.configEnvVar', undefined, 'Environment variable'),
                  dataIndex: 'env',
                  render: (value?: string) => (value ? <code>{value}</code> : <span className={styles.mutedText}>—</span>),
                },
                {
                  key: 'flags',
                  title: t('plugins.adapters.configFlags', undefined, 'Attributes'),
                  render: (_: unknown, hint: NonNullable<typeof adapterMeta.configHints>[number]) => (
                    <div className={styles.configFlags}>
                      {hint.required && <UITag variant="warning">{t('plugins.adapters.configRequired', undefined, 'Required')}</UITag>}
                      {hint.secret && <UITag>{t('plugins.adapters.configSecret', undefined, 'Secret')}</UITag>}
                      {!hint.required && !hint.secret && <span className={styles.mutedText}>—</span>}
                    </div>
                  ),
                },
                {
                  key: 'description',
                  title: t('plugins.adapters.configDescription', undefined, 'Description'),
                  dataIndex: 'description',
                  render: (value?: string) => value || <span className={styles.mutedText}>—</span>,
                },
              ]}
            />
          </div>
        ) : (
          <p className={styles.mutedText}>{t('plugins.adapters.configEnvEmpty', undefined, 'No configuration options declared.')}</p>
        )}
      </div>
    </div>
  ) : (
    <PluginMarkdownContent plain stripHeader={{ title: originalName, id: entry.id }} content={readme.data ?? null} loading={readme.isLoading && !!manifestEntry} error={readme.error?.message ?? null} emptyText={t('plugins.detail.noReadme', undefined, 'No README supplied.')} />
  );

  const tabItems = [
    {
      key: 'overview',
      label: t('plugins.common.overview', undefined, 'Overview'),
      children: (
        <MarketplacePackageOverview
          facts={facts}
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
          {adapterOverviewBody}
        </MarketplacePackageOverview>
      ),
    },
    ...(isPlugin ? [
      { key: 'permissions', label: t('plugins.common.permissions', undefined, 'Permissions'), children: manifest?.permissions
        ? <PermissionsView permissions={manifest.permissions} />
        : <UICard>{permissionLabels(manifest?.permissions).join(', ') || t('plugins.detail.noPermissionInfo', undefined, 'No permission information supplied.')}</UICard> },
    ] : []),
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
    {
      key: 'versions',
      label: t('plugins.common.versions', undefined, 'Versions'),
      children: (
        <PackageVersionsTab
          packageId={entry.id}
          packageName={name}
          kind={packageKind}
          scope={isPlatform ? 'platform' : 'project'}
          projectId={projectId}
          installedVersion={entry.version || manifest?.version}
          installedSource={entry.source}
          installedPinRevision={entry.pinRevision}
          isLocalLink={Boolean(entry.source === 'local' || entry.link)}
          stableVersion={registryDetail.data?.stableVersion ?? registrySummary?.stableVersion}
          channels={registryDetail.data?.channels ?? registrySummary?.channels}
          deprecated={registryDetail.data?.deprecated ?? registrySummary?.deprecated}
          deprecateMessage={registryDetail.data?.deprecateMessage ?? registrySummary?.deprecateMessage}
          trust={registryDetail.data?.trust ?? entry.trust}
          trustedInstallAvailable={registryTrust.isSuccess && registryTrust.data?.trustedInstallAvailable === true}
          canMutate={canWrite}
          versions={registryDetail.data?.versions ?? []}
          historyStatus={
            (registryDetail.isLoading || (registryCatalogList.isLoading && !effectiveHandle))
              ? 'loading'
              : registryDetail.isError
                ? 'error'
                : registryDetail.data
                  ? 'ready'
                  : (registryCatalogList.isError ? 'error' : 'unavailable')
          }
          historyError={
            registryDetail.error instanceof Error
              ? registryDetail.error.message
              : registryCatalogList.error instanceof Error
                ? registryCatalogList.error.message
                : undefined
          }
          permissionDiffUnavailable={Boolean(registryDetail.data && (!manifest || !Array.isArray(registryDetail.data.meta.permissions)))}
          onRefresh={async () => {
            await Promise.all([
              registryCatalogList.refetch(),
              registryTrust.refetch(),
              ...(effectiveHandle && effectiveName ? [registryDetail.refetch()] : []),
              ...(isPlugin ? [projectPlugins.refetch(), platformPlugins.refetch()] : [adapters.refetch()]),
            ]);
          }}
          onMutationSuccess={() => {
            void queryClient.invalidateQueries({ queryKey: ['marketplace'] });
            void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
            void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
          }}
        />
      ),
    },
  ];

  return <UIPage className={styles.page}>
    <MarketplaceBackLink />
    <UIPageHeader title={name} description={description}
      actions={<>
        {page && <UIButton variant="primary" onClick={() => navigate(page.route)}>{t('plugins.common.open', undefined, 'Open')}</UIButton>}
        {isPlugin && (() => {
          const manifestSettings = manifest
            ? {
                ...(manifest.studio?.settings?.pageId ? { customPageId: manifest.studio.settings.pageId } : {}),
                ...(manifest.studio?.settings?.query ? { customQuery: manifest.studio.settings.query } : {}),
                hasSchema: Boolean(manifest.configSection && manifest.settings?.schema),
                hasUserOverridable: Boolean(manifest.settings?.userOverridable?.length),
              }
            : undefined;
          const effectiveMeta = resolveEffectivePluginSettingsMeta({
            pluginId: entry.id,
            settingsMeta: entry.settingsMeta,
            registryPlugins: registry.plugins,
            manifestSettings,
            permissions: auth.status === 'authenticated' ? auth.permissions : undefined,
            authEnabled: auth.status === 'authenticated' && Boolean(auth.enforcePluginAccess),
          });
          const settingsTarget = canOpenPluginSettings(effectiveMeta)
            ? resolvePluginSettingsTarget(entry.id, effectiveMeta, registry.plugins)
            : undefined;
          return settingsTarget ? (
            <UIButton onClick={() => navigate(settingsTarget)}>
              {t('plugins.settings.openButton', undefined, 'Settings')}
            </UIButton>
          ) : null;
        })()}
        <UIButton icon={<UIIcon name="export" />} onClick={() => setShareOpen(true)}>{t('plugins.detail.share', undefined, 'Share')}</UIButton>
        {canRemove && <UIButton danger onClick={() => setRemoving(true)}>{t('plugins.common.remove', undefined, 'Remove')}</UIButton>}
        {manifestEntry && <UIButton icon={<UIIcon name="QuestionCircleOutlined" />} onClick={() => setAiOpen(true)}>{t('plugins.common.aiAssistant', undefined, 'AI Assistant')}</UIButton>}
      </>}
      tabs={<UITabs activeKey={activeTab} onChange={setActiveTab} items={tabItems} />}>
      {error && <UIAlert variant="error" message={error} showIcon />}
      {canToggle && <p style={{ margin: 0 }}><label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)' }}>{t('plugins.common.enabled', undefined, 'Enabled')} <UISwitch checked={entry.enabled} loading={changing} onChange={(value) => { void toggle(value); }} /></label></p>}
    </UIPageHeader>
    {manifestEntry && <>
      <RawManifestDrawer open={rawOpen} onClose={() => setRawOpen(false)} pluginRoot={manifestEntry.pluginRoot} manifest={manifestEntry.manifest} />
      <PluginAIAssistantModal open={aiOpen} onClose={() => setAiOpen(false)} pluginId={packageId} pluginName={name}
        onAsk={(question) => sources.plugins.askAboutPlugin(packageId, { question })} />
    </>}
    <SharePluginModal
      open={shareOpen}
      onClose={() => setShareOpen(false)}
      packageId={entry.id}
      name={name}
      version={entry.version || manifest?.version}
      kind={packageKind}
      scope={isPlatform ? 'platform' : 'project'}
      permissions={manifest?.permissions}
      manifest={manifest}
      adapterCapabilities={adapterCapabilities}
      adapterImplements={adapterMeta?.implements}
    />
    {removing && <MarketplaceRemovalDialog
      request={{ identity: packageId, name, kind: packageKind, scope: isPlatform ? 'platform' : 'project', activeSlots: isAdapter ? adapterActiveSlots : undefined }}
      onClose={() => setRemoving(false)}
    />}
  </UIPage>;
}
