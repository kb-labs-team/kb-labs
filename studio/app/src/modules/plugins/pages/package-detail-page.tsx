import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  UIAlert,
  UIButton,
  UICopyButton,
  UIDropdown,
  UIEmptyState,
  UIIcon,
  UIMessage,
  UIPage,
  UIPageHeader,
  UISkeletonDetail,
  UISwitch,
  UITable,
  UITabs,
  UITag,
  type UITabItem,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import {
  usePlatformAdapters,
  usePlatformPlugins,
  usePlatformUpdates,
  useProjectPlugins,
  useSetPlatformPackageEnabled,
  useUpdateProjectPlugin,
  type MarketplaceInstalledPackage,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getCsrfHeaders } from '@/auth/http-client';
import { getStudioAccess } from '@/auth/studio-access';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import { canManageInstalledPackage, canManagePackage } from '../model/marketplace-access';
import { computePermissionsFingerprintHex, evaluatePackageTrustState, useMarketplaceTrustStore } from '../model/marketplace-trust';
import { MarketplaceTrustGate } from '../components/marketplace-trust-gate';
import { PackageVersionsTab } from '../components/package-versions-tab';
import {
  evaluatePlatformCompatibility,
  formatAdapterSlotLabel,
  getAdapterDisplayName,
  isUpdateAvailable,
  packageDisplayName,
  resolvePackageIdentityFromParams,
  type PackageKind,
} from '../model/marketplace-catalog';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import {
  canOpenPluginSettings,
  resolveEffectivePluginSettingsMeta,
  resolvePluginSettingsTarget,
} from '../utils/plugin-settings-navigation';
import { MarketplaceBackLink, permissionLabels } from '../components/marketplace-detail-helpers';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { MarketplaceRemovalDialog } from '../components/marketplace-removal-dialog';
import { runMarketplaceOperation } from '../components/marketplace-operation';
import { formatShortIntegrity } from '../components/marketplace-package-row';
import { PluginMarkdownContent } from '../components/plugin-detail/plugin-markdown-content';
import { ChangelogTab } from '../components/plugin-detail/changelog-tab';
import { PermissionsView } from '../components/plugin-detail/permissions-view';
import { CapabilitiesTab } from '../components/plugin-detail/capabilities-tab';
import { RawManifestDrawer } from '../components/plugin-detail/raw-manifest-drawer';
import { toSafeExternalHttpUrl } from '../components/plugin-detail/plugin-status-strip';
import { PluginAIAssistantModal } from '../components/plugin-ai-assistant-modal';
import { SharePluginModal } from '../components/share-plugin-modal';
import styles from '../components/marketplace-detail.module.css';

function AdapterContents({
  entry,
  canViewPlatform,
}: {
  entry: MarketplaceInstalledPackage;
  canViewPlatform: boolean;
}) {
  const { t } = useLocale();
  const meta = entry.adapterMeta;
  const activeSlots = meta?.activeSlots ?? [];
  const configHints = meta?.configHints ?? [];

  return (
    <div className={styles.adapterOverview}>
      <p className={styles.adapterDescription}>
        {entry.description || t('plugins.adapters.noDescription', undefined, 'No adapter description provided.')}
      </p>

      <div className={styles.adapterSection}>
        <h3 className={styles.adapterSectionTitle}>
          {t('plugins.adapters.activeSlots', undefined, 'Active slots')}
        </h3>
        {activeSlots.length > 0 ? (
          <div className={styles.tagList}>
            {activeSlots.map((slot) => (
              <UITag key={slot} variant="info">{formatAdapterSlotLabel(slot)}</UITag>
            ))}
          </div>
        ) : (
          <p className={styles.mutedText}>
            {t('plugins.installed.unboundSlot', undefined, 'Unbound')}
          </p>
        )}
        {canViewPlatform && (
          <div>
            <Link to={PLATFORM_ADMIN_PATHS.ADAPTERS} className={styles.factLink}>
              <UIIcon name="sliders-horizontal" size="xs" />
              <span>{t('plugins.adapters.configureInPlatform', undefined, 'Configure in Platform Adapters')}</span>
            </Link>
          </div>
        )}
      </div>

      {configHints.length > 0 && (
        <div className={styles.adapterSection}>
          <h3 className={styles.adapterSectionTitle}>
            {t('plugins.adapters.configTitle', undefined, 'Configuration & environment variables')}
          </h3>
          <div className={styles.configTableWrap}>
            <UITable
              className={styles.configTable}
              size="small"
              pagination={false}
              rowKey="key"
              dataSource={configHints}
              columns={[
                {
                  key: 'key',
                  title: t('plugins.common.id', undefined, 'Key'),
                  dataIndex: 'key',
                  render: (value: string, hint: (typeof configHints)[number]) => (
                    <>
                      <code>{value}</code>
                      {hint.required && <div className={styles.configFlags}><UITag variant="warning">{t('plugins.common.required', undefined, 'Required')}</UITag></div>}
                    </>
                  ),
                },
                {
                  key: 'env',
                  title: t('plugins.adapters.envVar', undefined, 'Env'),
                  dataIndex: 'env',
                  render: (value?: string) => (value ? <code>{value}</code> : '—'),
                },
                {
                  key: 'description',
                  title: t('plugins.common.description', undefined, 'Description'),
                  dataIndex: 'description',
                  render: (value?: string) => value || '—',
                },
              ]}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function PackageDetailPage() {
  const { locale, t } = useLocale();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sources = useDataSources();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
  const { projectId: activeProjectId } = useProjectContext();
  const projectId = searchParams.get('projectId') || activeProjectId;
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { registry } = useRegistryV2();

  const trustQuery = useMarketplaceTrustStore();

  const isRegistryRoute = Boolean(params.handle && params.name && !params.scope && !params.packageId && !params.pluginId);
  const queryKind = searchParams.get('kind');
  const routeKind = params.kind === 'adapter' || queryKind === 'adapter'
    ? 'adapter'
    : params.kind === 'plugin' || queryKind === 'plugin'
      ? 'plugin'
      : undefined;
  const resolvedId = isRegistryRoute ? '' : resolvePackageIdentityFromParams(params);

  const registryPkg = useQuery({
    queryKey: ['marketplace', 'registry', params.handle ?? '', params.name ?? ''],
    queryFn: () => sources.marketplaceRegistry.getPackage(params.handle!, params.name!),
    enabled: isRegistryRoute,
  });
  const registryTrust = useQuery({
    queryKey: ['marketplace', 'registry', 'status'],
    queryFn: () => sources.marketplaceRegistry.getStatus(),
    enabled: isRegistryRoute,
  });
  const platformUpdates = usePlatformUpdates(sources.platform);

  const targetIdentity = isRegistryRoute ? (registryPkg.data?.meta.identity ?? '') : resolvedId;

  const projectPlugins = useProjectPlugins(sources.projectPlugins, projectId);
  const platformPlugins = usePlatformPlugins(sources.marketplaceInventory);
  const adapters = usePlatformAdapters(sources.marketplaceInventory);
  const setPlatformEnabled = useSetPlatformPackageEnabled(sources.marketplaceInventory);
  const updateProjectPlugin = useUpdateProjectPlugin(sources.projectPlugins, projectId);

  const manifests = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => sources.plugins.getPlugins(),
    staleTime: 30_000,
    retry: false,
  });

  const manifestEntry = targetIdentity
    ? manifests.data?.manifests.find((entry) => entry.pluginId === targetIdentity)
    : undefined;

  const readme = useQuery({
    queryKey: ['marketplace', 'readme', targetIdentity],
    queryFn: () => sources.plugins.getPluginReadme(targetIdentity),
    enabled: Boolean(manifestEntry),
    retry: false,
  });

  const [activeTab, setActiveTab] = useState<string>(params.tab || 'overview');
  const installedRegistryAddress = (() => {
    if (isRegistryRoute || !targetIdentity) { return null; }
    if (targetIdentity.startsWith('@') && targetIdentity.includes('/')) {
      const [scopePart, ...rest] = targetIdentity.slice(1).split('/');
      const namePart = rest.join('/');
      if (scopePart && namePart) {
        return { handle: scopePart, name: namePart };
      }
    }
    return null;
  })();
  const installedRegistryLookup = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', 'installed-lookup', targetIdentity],
    queryFn: () => sources.marketplaceRegistry.listPackages(targetIdentity),
    enabled: !isRegistryRoute && Boolean(targetIdentity) && activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const installedRegistrySummary = !isRegistryRoute
    ? installedRegistryLookup.data?.find((item) => (item.identity ?? item.fullName) === targetIdentity)
    : undefined;
  const effectiveInstalledHandle = installedRegistrySummary?.handle ?? installedRegistryAddress?.handle ?? '';
  const effectiveInstalledName = installedRegistrySummary?.name ?? installedRegistryAddress?.name ?? '';
  const installedRegistryPkg = useQuery({
    queryKey: ['marketplace', 'registry', effectiveInstalledHandle, effectiveInstalledName],
    queryFn: () => sources.marketplaceRegistry.getPackage(effectiveInstalledHandle, effectiveInstalledName),
    enabled: !isRegistryRoute && Boolean(effectiveInstalledHandle && effectiveInstalledName) && activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const effectiveRegistryTrust = useQuery({
    queryKey: ['marketplace', 'registry', 'status'],
    queryFn: () => sources.marketplaceRegistry.getStatus(),
    enabled: !isRegistryRoute && activeTab === 'versions',
    staleTime: 30_000,
    retry: false,
  });
  const [rawOpen, setRawOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [installRequest, setInstallRequest] = useState<MarketplaceInstallRequest | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const changelog = useQuery({
    queryKey: ['marketplace', 'changelog', targetIdentity],
    queryFn: () => sources.plugins.getPluginChangelog(targetIdentity),
    enabled: Boolean(manifestEntry) && activeTab === 'changelog',
    staleTime: 5 * 60_000,
    retry: false,
  });

  const projectPluginEntry = targetIdentity
    ? projectPlugins.data?.find((item) => item.id === targetIdentity && item.scope !== 'platform')
    : undefined;
  const platformPluginEntry = targetIdentity
    ? (platformPlugins.data?.find((item) => item.id === targetIdentity)
      ?? projectPlugins.data?.find((item) => item.id === targetIdentity && item.scope === 'platform'))
    : undefined;
  const adapterEntry = targetIdentity ? adapters.data?.find((item) => item.id === targetIdentity) : undefined;

  const requestedScope = searchParams.get('scope');
  const installedEntry: MarketplaceInstalledPackage | undefined =
    routeKind === 'adapter'
      ? (requestedScope === 'project' ? undefined : adapterEntry)
      : requestedScope === 'platform'
        ? (routeKind === 'plugin' ? platformPluginEntry : (platformPluginEntry ?? adapterEntry))
        : requestedScope === 'project'
          ? projectPluginEntry
          : projectPluginEntry ?? platformPluginEntry ?? (routeKind === 'plugin' ? undefined : adapterEntry);

  const isAdapter =
    routeKind === 'adapter'
    || installedEntry?.primaryKind === 'adapter'
    || registryPkg.data?.primaryKind === 'adapter'
    || (!manifestEntry && !projectPluginEntry && !platformPluginEntry && Boolean(adapterEntry));

  const packageKind: PackageKind = isAdapter ? 'adapter' : 'plugin';
  const manifest = manifestEntry?.manifest;
  const localizedDisplay = !isAdapter && locale !== 'en' && targetIdentity
    ? manifestI18n[targetIdentity]?.manifest?.display
    : undefined;

  const displayName = installedEntry
    ? isAdapter
      ? getAdapterDisplayName(installedEntry)
      : localizedDisplay?.name || manifest?.display?.name || packageDisplayName(installedEntry.id, 'plugin')
    : isRegistryRoute && registryPkg.data
      ? localizedDisplay?.name || registryPkg.data.meta.name
      : localizedDisplay?.name || manifest?.display?.name || (targetIdentity ? packageDisplayName(targetIdentity, packageKind) : '');

  const description = isAdapter
    ? installedEntry?.description
    : localizedDisplay?.description || manifest?.display?.description || registryPkg.data?.meta.description;

  const visitedIcon = manifest?.display?.icon
    ?? registry.plugins.find((item) => item.pluginId === targetIdentity)?.menus?.find((menu) => !menu.parentId)?.icon;
  useMarketplaceVisit(displayName || undefined, targetIdentity ? `${packageKind}:${targetIdentity}` : undefined, visitedIcon);

  const [computedPermFp, setComputedPermFp] = useState<string | null>(null);
  const reviewPermissions = installedEntry?.source === 'local'
    ? installedEntry.permissions
    : manifest ? (manifest.permissions ?? {}) : undefined;
  const rawPermsKey = JSON.stringify(reviewPermissions) ?? '';

  useEffect(() => {
    let active = true;
    if (!manifest) {
      setComputedPermFp(null);
      return;
    }
    void computePermissionsFingerprintHex(manifest.permissions).then((hex) => {
      if (active) setComputedPermFp(hex);
    });
    return () => { active = false; };
  }, [rawPermsKey]);

  const inventoryLoading = !installedEntry && (
    (Boolean(projectId) && projectPlugins.isLoading)
    || platformPlugins.isLoading
    || adapters.isLoading
  );
  const inventoryError = !installedEntry && (
    (Boolean(projectId) && projectPlugins.isError)
    || platformPlugins.isError
    || adapters.isError
  );

  const isLoading = (isRegistryRoute && registryPkg.isLoading)
    || (!installedEntry && !manifestEntry && !registryPkg.data && !registryPkg.isError && (
      inventoryLoading || manifests.isLoading
    ));

  if (isLoading) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UISkeletonDetail variant="page" />
      </UIPage>
    );
  }

  if (isRegistryRoute && registryPkg.isError && !installedEntry && !manifestEntry) {
    const errStatus = (registryPkg.error as { status?: number } | null)?.status;
    const isNotFound = errStatus === 404;
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UIEmptyState
          title={isNotFound
            ? t('plugins.detail.packageNotFound', undefined, 'Package not found')
            : t('plugins.detail.packageUnavailable', undefined, 'Package unavailable')}
          description={registryPkg.error instanceof Error
            ? registryPkg.error.message
            : t('plugins.detail.registryNotFound', undefined, 'Registry package not found.')}
        />
        <div className={styles.actionRow}>
          {!isNotFound && (
            <UIButton variant="primary" onClick={() => { void registryPkg.refetch(); }}>
              {t('plugins.common.retry', undefined, 'Retry')}
            </UIButton>
          )}
          <UIButton onClick={() => navigate('/marketplace')}>
            {t('plugins.marketplace.backToMarketplace', undefined, 'Back to Marketplace')}
          </UIButton>
        </div>
      </UIPage>
    );
  }

  const found = Boolean(installedEntry || manifestEntry || registryPkg.data);
  if (inventoryError && !found) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UIEmptyState
          title={t('plugins.detail.installedUnavailable', undefined, 'Installed inventory unavailable')}
          description={t('plugins.detail.retryBeforeInstalling', undefined, 'Retry before installing.')}
        />
        <div className={styles.actionRow}>
          <UIButton
            variant="primary"
            onClick={() => {
              if (projectId && projectPlugins.isError) { void projectPlugins.refetch(); }
              if (platformPlugins.isError) { void platformPlugins.refetch(); }
              if (adapters.isError) { void adapters.refetch(); }
            }}
          >
            {t('plugins.common.retry', undefined, 'Retry')}
          </UIButton>
          <UIButton onClick={() => navigate('/marketplace')}>
            {t('plugins.marketplace.backToMarketplace', undefined, 'Back to Marketplace')}
          </UIButton>
        </div>
      </UIPage>
    );
  }
  if (!found || !targetIdentity) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UIEmptyState
          title={t('plugins.detail.packageNotFound', undefined, 'Package not found')}
          description={t('plugins.detail.packageNotFoundDesc', undefined, 'This package is not available in the selected scope or catalog.')}
        />
        <div className={styles.sectionTopGap}>
          <UIButton onClick={() => navigate('/marketplace')}>
            {t('plugins.marketplace.backToMarketplace', undefined, 'Back to Marketplace')}
          </UIButton>
        </div>
      </UIPage>
    );
  }

  const isPlatform = installedEntry ? installedEntry.scope === 'platform' || isAdapter : isAdapter;
  const shadowsPlatform = Boolean(projectPluginEntry && platformPluginEntry);
  const canManageInstalled = installedEntry
    ? canManageInstalledPackage(auth, packageKind, isPlatform ? 'platform' : 'project')
    : false;
  const canInstall = canManagePackage(auth, packageKind);
  const canToggle = Boolean(installedEntry && canManageInstalled && (
    isPlatform
      ? Boolean(sources.marketplaceInventory.enablePlatformPackage && sources.marketplaceInventory.disablePlatformPackage)
      : Boolean(projectId)
  ));
  const canRemove = Boolean(installedEntry && canManageInstalled && (
    isPlatform
      ? Boolean(sources.marketplaceInventory.uninstallPlatformPackage)
      : Boolean(projectId)
  ));

  const version = installedEntry?.version || manifest?.version || registryPkg.data?.meta.version;
  const catalogVersion = manifest?.version || registryPkg.data?.meta.version;
  const hasUpdate = Boolean(
    installedEntry && !isAdapter && canManageInstalled && isUpdateAvailable(installedEntry.version, catalogVersion),
  );
  const currentPlatformVersion = registryTrust.data?.platformVersion ?? platformUpdates.data?.currentVersion;
  const compatibilityIssue = evaluatePlatformCompatibility(
    registryPkg.data?.meta.compatibility ?? (manifest as { compatibility?: Parameters<typeof evaluatePlatformCompatibility>[0] } | undefined)?.compatibility,
    currentPlatformVersion,
  );
  const compatibilityMessage = compatibilityIssue?.requiredRange
    ? t('plugins.discover.incompatibleRange', { range: compatibilityIssue.requiredRange }, 'Requires platform {range}')
    : t('plugins.discover.incompatibleGeneric', undefined, 'Incompatible with platform');
  const compatibilityDescription = compatibilityIssue?.reason
    ? compatibilityIssue.reason
    : compatibilityIssue?.requiredRange && compatibilityIssue.currentVersion
      ? t(
        'plugins.discover.incompatibleTooltip',
        { range: compatibilityIssue.requiredRange, current: compatibilityIssue.currentVersion },
        'Requires platform {range} (current: v{current})',
      )
      : undefined;
  const trustState = installedEntry
    ? evaluatePackageTrustState({
        entry: installedEntry,
        kind: packageKind,
        scope: isPlatform ? 'platform' : 'project',
        projectId,
        version,
        trustStore: trustQuery.data,
        computedPermFp,
        hasManifest: Boolean(manifest),
        assumeUntrustedWhenStoreUnavailable: true,
      })
    : null;
  const isTrustPaused = Boolean(installedEntry && installedEntry.enabled !== false && trustState?.needsTrust);

  const registered = !isAdapter ? registry.plugins.find((item) => item.pluginId === targetIdentity) : undefined;
  const openPage = installedEntry?.enabled && registered
    ? registered.pages.find((page) => !page.route.includes(':'))
    : undefined;

  const manifestSettings = manifest
    ? {
        ...(manifest.studio?.settings?.pageId ? { customPageId: manifest.studio.settings.pageId } : {}),
        ...(manifest.studio?.settings?.query ? { customQuery: manifest.studio.settings.query } : {}),
        hasSchema: Boolean(manifest.configSection && manifest.settings?.schema),
        hasUserOverridable: Boolean(manifest.settings?.userOverridable?.length),
      }
    : undefined;
  const effectiveSettingsMeta = !isAdapter && installedEntry?.enabled
    ? resolveEffectivePluginSettingsMeta({
        pluginId: targetIdentity,
        settingsMeta: installedEntry.settingsMeta,
        registryPlugins: registry.plugins,
        manifestSettings,
        permissions: auth.status === 'authenticated' ? auth.permissions : undefined,
        authEnabled: auth.status === 'authenticated' && Boolean(auth.enforcePluginAccess),
      })
    : undefined;
  const settingsPath = effectiveSettingsMeta && canOpenPluginSettings(effectiveSettingsMeta)
    ? resolvePluginSettingsTarget(targetIdentity, effectiveSettingsMeta, registry.plugins)
    : undefined;

  const sourceLabel = installedEntry?.source
    ? installedEntry.source
    : isRegistryRoute
      ? t('plugins.source.registry', undefined, 'Registry')
      : t('plugins.source.localInstallation', undefined, 'Available on this installation');

  const cliInstallCmd = installedEntry
    ? `kb marketplace remove ${targetIdentity}`
    : version
      ? `kb marketplace install ${targetIdentity}@${version}`
      : `kb marketplace install ${targetIdentity}`;

  const cliRunCmd = manifest?.cli?.commands?.[0]?.path
    ? `kb ${String(manifest.cli.commands[0].path).replace(/:/g, ' ')} --help`
    : undefined;

  const shortIntegrity = formatShortIntegrity(installedEntry?.integrity);
  const safeHomepage = toSafeExternalHttpUrl(manifest?.display?.homepage);
  const safeRepository = toSafeExternalHttpUrl(manifest?.display?.repository);

  const toggle = async (enabled: boolean) => {
    if (!canToggle || changing || !installedEntry) return;
    const target = isPlatform ? 'platform' : projectId!;
    setChanging(true);
    setActionError(null);
    try {
      await runMarketplaceOperation(
        `enable:${target}:${targetIdentity}:${enabled}`,
        () => isPlatform
          ? setPlatformEnabled.mutateAsync({ packageId: targetIdentity, enabled })
          : enabled
            ? sources.projectPlugins.enablePlugin(target, targetIdentity)
            : sources.projectPlugins.disablePlugin(target, targetIdentity),
        () => {
          void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
          void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
          if (projectId) { void queryClient.invalidateQueries({ queryKey: ['projectPlugins', projectId] }); }
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      UIMessage.success(enabled
        ? t('plugins.installed.enabledToast', { id: displayName }, 'Enabled {id}')
        : t('plugins.installed.disabledToast', { id: displayName }, 'Disabled {id}'));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('plugins.installed.updateErrorShort', undefined, 'Could not update the package.'));
    } finally {
      setChanging(false);
    }
  };

  const handleUpdate = async () => {
    if (updating || isAdapter) return;
    if (!isPlatform && !projectId) return;
    setUpdating(true);
    setActionError(null);
    const opKey = `marketplace:update:${isPlatform ? 'platform' : projectId}:${targetIdentity}`;
    UIMessage.open({
      key: opKey,
      type: 'loading',
      content: t('plugins.updates.updatingToast', { name: displayName, version: catalogVersion ?? '' }, 'Updating {name} to v{version}…'),
      duration: 0,
    });
    try {
      if (isPlatform) {
        // Platform plugins must update platform scope, never the active project (S-434.4).
        const res = await fetch('/api/v1/marketplace/packages/update', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
          body: JSON.stringify({ scope: 'platform', packageIds: [targetIdentity] }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
          throw new Error(body?.error?.message ?? t('plugins.detail.updateHttpError', { status: res.status }, 'Update failed ({status})'));
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] }),
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'registry', 'catalog', 'updates'] }),
          queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] }),
        ]);
      } else {
        await updateProjectPlugin.mutateAsync(targetIdentity);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'registry', 'catalog', 'updates'] }),
          queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] }),
        ]);
      }
      UIMessage.open({
        key: opKey,
        type: 'success',
        content: t('plugins.discover.updatedToast', { name: displayName, version: catalogVersion ?? '' }, 'Updated {name} to v{version}'),
      });
    } catch (err) {
      UIMessage.destroy(opKey);
      setActionError(err instanceof Error ? err.message : t('plugins.discover.updateError', { name: displayName }, 'Could not update {name}. Try again.'));
    } finally {
      setUpdating(false);
    }
  };

  const hasCapabilities = Boolean(manifest && (
    (manifest.cli?.commands?.length ?? 0)
    + (manifest.rest?.routes?.length ?? 0)
    + (manifest.workflows?.handlers?.length ?? 0)
    + (manifest.jobs?.handlers?.length ?? 0)
  ) > 0);
  const registryReadme = isRegistryRoute ? (registryPkg.data?.meta.readme ?? null) : null;
  const registryPermissions = isRegistryRoute ? registryPkg.data?.meta.permissions : undefined;
  const effectiveRegistryPkg = isRegistryRoute ? registryPkg.data : installedRegistryPkg.data;
  const registryVersions = isRegistryRoute
    ? registryPkg.data?.versions
    : (installedRegistryPkg.data?.versions ?? []);
  const showVersionsTab = isRegistryRoute ? registryPkg.data?.versions !== undefined : Boolean(installedEntry);
  const versionsHistoryStatus: 'loading' | 'ready' | 'error' | 'unavailable' = isRegistryRoute
    ? (registryPkg.isLoading ? 'loading' : registryPkg.isError ? 'error' : 'ready')
    : (installedRegistryPkg.isLoading || (installedRegistryLookup.isLoading && !effectiveInstalledHandle))
      ? 'loading'
      : installedRegistryPkg.isError
        ? 'error'
        : installedRegistryPkg.data
          ? 'ready'
          : (installedRegistryLookup.isError ? 'error' : 'unavailable');
  const versionsHistoryError = isRegistryRoute
    ? (registryPkg.error instanceof Error ? registryPkg.error.message : undefined)
    : (installedRegistryPkg.error instanceof Error
      ? installedRegistryPkg.error.message
      : installedRegistryLookup.error instanceof Error
        ? installedRegistryLookup.error.message
        : undefined);
  const versionsTrustedInstallAvailable = isRegistryRoute
    ? (registryTrust.isSuccess && registryTrust.data?.trustedInstallAvailable === true)
    : (effectiveRegistryTrust.isSuccess && effectiveRegistryTrust.data?.trustedInstallAvailable === true);
  const versionsCanMutate = installedEntry
    ? canManageInstalledPackage(auth, packageKind, isPlatform ? 'platform' : 'project')
    : canManagePackage(auth, packageKind);
  const versionsTargetPermissionsMissing = Boolean(
    effectiveRegistryPkg && !Array.isArray(effectiveRegistryPkg.meta.permissions),
  );
  const tabItems: UITabItem[] = [
    {
      key: 'overview',
      label: t('plugins.common.overview', undefined, 'Overview'),
      children: isAdapter && installedEntry ? (
        <AdapterContents entry={installedEntry} canViewPlatform={canViewPlatform} />
      ) : (
        <section className={styles.readme} aria-label={t('plugins.detail.readmeAria', undefined, 'README')}>
          <PluginMarkdownContent
            plain
            content={isRegistryRoute && !manifestEntry ? registryReadme : (readme.data ?? registryReadme)}
            loading={isRegistryRoute && !manifestEntry ? false : readme.isLoading}
            error={isRegistryRoute && !manifestEntry ? null : (readme.isError ? (readme.error instanceof Error ? readme.error.message : t('plugins.detail.readmeLoadError', undefined, 'Could not load README')) : null)}
            emptyText={isRegistryRoute
              ? t('plugins.detail.noReadme', undefined, 'No README supplied.')
              : t('plugins.detail.noReadmeFile', undefined, 'This plugin has no README.md')}
            stripHeader={{ title: displayName, id: targetIdentity }}
          />
        </section>
      ),
    },
    ...(hasCapabilities && manifest ? [{
      key: 'capabilities',
      label: t('plugins.common.capabilities', undefined, 'Capabilities'),
      children: (
        <CapabilitiesTab
          cliCommands={manifest.cli?.commands ?? []}
          restRoutes={manifest.rest?.routes ?? []}
          workflowHandlers={manifest.workflows?.handlers ?? []}
          jobs={manifest.jobs?.handlers ?? []}
        />
      ),
    }] : []),
    ...(!isAdapter && manifest?.permissions ? [{
      key: 'permissions',
      label: t('plugins.common.permissions', undefined, 'Permissions'),
      children: <PermissionsView permissions={manifest.permissions} />,
    }] : isRegistryRoute && registryPermissions !== undefined ? [{
      key: 'permissions',
      label: t('plugins.common.permissions', undefined, 'Permissions'),
      children: (
        <div className={styles.adapterSection}>
          <h3 className={styles.adapterSectionTitle}>
            {t('plugins.detail.declaredPermissions', undefined, 'Declared permissions')}
          </h3>
          {registryPermissions.length > 0 ? (
            <ul className={styles.registryPermList}>
              {registryPermissions.map((permission) => (
                <li key={permission}>
                  <code className={styles.trustPermChip}>{permission}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.mutedText}>
              {t('plugins.detail.noPermissionsDeclared', undefined, 'No permissions declared.')}
            </p>
          )}
        </div>
      ),
    }] : []),
    ...(showVersionsTab ? [{
      key: 'versions',
      label: t('plugins.common.versions', undefined, 'Versions'),
      children: (
        <PackageVersionsTab
          packageId={targetIdentity}
          packageName={displayName}
          kind={packageKind}
          scope={isPlatform ? 'platform' : 'project'}
          projectId={projectId}
          installedVersion={installedEntry?.version}
          installedSource={installedEntry?.source}
          installedPinRevision={installedEntry?.pinRevision}
          isLocalLink={Boolean(installedEntry && (installedEntry.source === 'local' || installedEntry.link))}
          stableVersion={effectiveRegistryPkg?.stableVersion ?? installedRegistrySummary?.stableVersion}
          channels={effectiveRegistryPkg?.channels ?? installedRegistrySummary?.channels}
          deprecated={effectiveRegistryPkg?.deprecated ?? installedRegistrySummary?.deprecated}
          deprecateMessage={effectiveRegistryPkg?.deprecateMessage ?? installedRegistrySummary?.deprecateMessage}
          trust={effectiveRegistryPkg?.trust ?? installedEntry?.trust}
          trustedInstallAvailable={versionsTrustedInstallAvailable}
          inventoryReady={!inventoryLoading && !inventoryError}
          canMutate={versionsCanMutate}
          versions={registryVersions ?? []}
          historyStatus={versionsHistoryStatus}
          historyError={versionsHistoryError}
          permissionDiffUnavailable={Boolean((installedEntry && !manifest) || versionsTargetPermissionsMissing)}
          onRefresh={async () => {
            await Promise.all([
              ...(isRegistryRoute
                ? [registryPkg.refetch(), registryTrust.refetch()]
                : [installedRegistryLookup.refetch(), effectiveRegistryTrust.refetch(), ...(effectiveInstalledHandle && effectiveInstalledName ? [installedRegistryPkg.refetch()] : [])]),
              ...(projectId ? [projectPlugins.refetch()] : []),
              platformPlugins.refetch(),
              adapters.refetch(),
            ]);
          }}
          onMutationSuccess={() => {
            void queryClient.invalidateQueries({ queryKey: ['marketplace'] });
            void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
            void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
          }}
        />
      ),
    }] : []),
    ...(manifestEntry ? [{
      key: 'changelog',
      label: t('plugins.common.changelog', undefined, 'Changelog'),
      children: (
        <ChangelogTab
          content={changelog.data ?? null}
          loading={changelog.isLoading}
          error={changelog.isError ? null : null}
        />
      ),
    }] : []),
  ];

  const declaredLocales = (manifest as { i18n?: { locales?: string[] } } | undefined)?.i18n?.locales;

  return (
    <UIPage className={styles.page}>
      <MarketplaceBackLink />
      <UIPageHeader
        title={displayName}
        description={description}
        actions={(
          <>
            {openPage && (
              <UIButton variant="primary" onClick={() => navigate(openPage.route)}>
                {t('plugins.common.open', undefined, 'Open')}
              </UIButton>
            )}
            {hasUpdate && (
              <UIButton
                variant={openPage ? 'default' : 'primary'}
                loading={updating}
                disabled={Boolean(compatibilityIssue)}
                onClick={() => { void handleUpdate(); }}
              >
                {t('plugins.common.update', undefined, 'Update')}
              </UIButton>
            )}
            {!installedEntry && canInstall && !inventoryError && (
              <UIButton
                variant="primary"
                loading={inventoryLoading}
                disabled={inventoryLoading || (packageKind === 'plugin' && !projectId) || (isRegistryRoute && !registryTrust.data?.trustedInstallAvailable) || Boolean(compatibilityIssue)}
                onClick={() => setInstallRequest({
                  kind: packageKind,
                  identity: targetIdentity,
                  name: displayName,
                  version,
                  source: isRegistryRoute ? 'registry' : 'gateway',
                  trusted: isRegistryRoute ? registryTrust.data?.trustedInstallAvailable : undefined,
                  permissions: permissionLabels(manifest?.permissions ?? registryPkg.data?.meta.permissions),
                  ...(compatibilityIssue ? { compatibilityIssue } : {}),
                })}
              >
                {t('plugins.common.install', undefined, 'Install')}
              </UIButton>
            )}
            {isAdapter && canViewPlatform && (
              <UIButton
                icon={<UIIcon name="sliders-horizontal" size="sm" />}
                onClick={() => navigate(PLATFORM_ADMIN_PATHS.ADAPTERS)}
              >
                {t('plugins.adapters.manageSlots', undefined, 'Manage slots')}
              </UIButton>
            )}
            {settingsPath && (
              <UIButton onClick={() => navigate(settingsPath)}>
                {t('plugins.settings.openButton', undefined, 'Settings')}
              </UIButton>
            )}
            {canToggle && installedEntry && (
              <label className={styles.enableToggle}>
                <UISwitch
                  size="small"
                  aria-label={t('plugins.installed.enableAria', { name: displayName }, 'Enable {name}')}
                  checked={installedEntry.enabled}
                  loading={changing}
                  onChange={(checked) => { void toggle(checked); }}
                />
                <span className={styles.enableToggleLabel}>
                  {installedEntry.enabled
                    ? t('plugins.common.enabled', undefined, 'Enabled')
                    : t('plugins.common.disabled', undefined, 'Disabled')}
                </span>
              </label>
            )}
            {(() => {
              const moreItems = [
                ...(installedEntry ? [{
                  key: 'share',
                  label: t('plugins.detail.share', undefined, 'Share'),
                  icon: <UIIcon name="export" size="sm" />,
                  onClick: () => setShareOpen(true),
                }] : []),
                ...(manifestEntry ? [{
                  key: 'ai',
                  label: t('plugins.common.aiAssistant', undefined, 'AI Assistant'),
                  icon: <UIIcon name="QuestionCircleOutlined" size="sm" />,
                  onClick: () => setAiOpen(true),
                }] : []),
                ...(canRemove && installedEntry ? [
                  ...((installedEntry || manifestEntry) ? [{ type: 'divider' as const }] : []),
                  {
                    key: 'remove',
                    label: t('plugins.common.remove', undefined, 'Remove'),
                    icon: <UIIcon name="trash" size="sm" />,
                    danger: true,
                    onClick: () => setRemoving(true),
                  },
                ] : []),
              ];
              if (moreItems.length === 0) return null;
              return (
                <UIDropdown trigger={['click']} placement="bottomRight" menu={{ items: moreItems }}>
                  <UIButton
                    variant="default"
                    aria-label={t('plugins.detail.moreActions', undefined, 'More actions')}
                    icon={<UIIcon name="more-horizontal" size="base" />}
                  />
                </UIDropdown>
              );
            })()}
          </>
        )}
      />

      {actionError && <UIAlert variant="error" message={actionError} showIcon className={styles.alertGap} />}
      {compatibilityIssue && (
        <UIAlert
          variant="warning"
          message={compatibilityMessage}
          {...(compatibilityDescription ? { description: compatibilityDescription } : {})}
          showIcon
          className={styles.alertGap}
        />
      )}
      {inventoryError && (
        <UIAlert
          variant="warning"
          message={t('plugins.detail.installedUnavailable', undefined, 'Installed inventory unavailable')}
          description={t('plugins.detail.retryBeforeInstalling', undefined, 'Retry before installing.')}
          showIcon
          className={styles.alertGap}
          action={(
            <UIButton
              size="small"
              onClick={() => {
                if (projectId && projectPlugins.isError) { void projectPlugins.refetch(); }
                if (platformPlugins.isError) { void platformPlugins.refetch(); }
                if (adapters.isError) { void adapters.refetch(); }
              }}
            >
              {t('plugins.common.retry', undefined, 'Retry')}
            </UIButton>
          )}
        />
      )}

      {installedEntry && (installedEntry as { signatureStatus?: string }).signatureStatus === 'invalid' && (
        <div className={styles.alertGap}>
          <UIAlert
            variant="error"
            showIcon
            message={t('plugins.trust.invalidSignatureTitle', undefined, 'Invalid signature detected')}
            description={t('plugins.trust.invalidSignatureDesc', undefined, 'One or more releases carry an invalid signature and cannot be installed (fail-closed).')}
          />
        </div>
      )}

      {installedEntry && (installedEntry as { signatureStatus?: string }).signatureStatus !== 'invalid' && trustState?.requiresGate && (
          <div className={styles.alertGap}>
            <MarketplaceTrustGate
              id={targetIdentity}
              kind={packageKind}
              scope={isPlatform ? 'platform' : 'project'}
              {...(!isPlatform && projectId ? { projectId } : {})}
              version={version || '0.0.0'}
              source={installedEntry.source}
              tier={trustState.tier}
              {...(trustState.driftReason ? { driftReason: trustState.driftReason } : {})}
              {...(trustState.sha256 ? { artifactSha256: trustState.sha256 } : {})}
              {...(trustState.resolvedPath ? { resolvedPath: trustState.resolvedPath } : {})}
              isLinked={trustState.isLinked}
              isLocalTopology={trustQuery.data?.topology === 'local'}
              permissions={permissionLabels(reviewPermissions)}
              rawPermissions={reviewPermissions}
              canManageTrust={getStudioAccess(auth).canManageMarketplaceTrust}
              onChanged={() => {
                void queryClient.invalidateQueries({ queryKey: ['marketplace'] });
                void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
                void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
              }}
            />
          </div>
      )}

      <div className={styles.detailLayout}>
        <div className={styles.detailMain}>
          <UITabs
            activeKey={tabItems.some((item) => item.key === activeTab) ? activeTab : 'overview'}
            onChange={setActiveTab}
            items={tabItems}
          />
        </div>

        <aside className={styles.facts} aria-label={t('plugins.detail.detailsAria', undefined, 'Package details')}>
          <h3 className={styles.factsHeading}>{t('plugins.common.details', undefined, 'Details')}</h3>

          {cliRunCmd && (
            <div className={styles.cliGroup}>
              <span className={styles.cliLabel}>{t('plugins.detail.cliRunLabel', undefined, 'CLI')}</span>
              <div className={styles.cliBox}>
                <UITooltip title={cliRunCmd} onlyWhenTruncated>
                  <code className={styles.cliCode}>{cliRunCmd}</code>
                </UITooltip>
                <UICopyButton
                  value={cliRunCmd}
                  size="small"
                  aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command')}
                  copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
                />
              </div>
            </div>
          )}

          <div className={styles.cliGroup}>
            <span className={styles.cliLabel}>
              {installedEntry
                ? t('plugins.detail.cliRemoveLabel', undefined, 'Remove via CLI')
                : t('plugins.detail.cliInstallLabel', undefined, 'Install via CLI')}
            </span>
            <div className={styles.cliBox}>
              <UITooltip title={cliInstallCmd} onlyWhenTruncated>
                <code className={styles.cliCode}>{cliInstallCmd}</code>
              </UITooltip>
              <UICopyButton
                value={cliInstallCmd}
                size="small"
                aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command')}
                copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
              />
            </div>
          </div>

          <dl>
            <div className={styles.fact}>
              <dt>{t('plugins.detail.status', undefined, 'Status')}</dt>
              <dd>
                <span className={styles.statusInline}>
                  <span
                    className={`${styles.statusDot}${
                      isTrustPaused
                        ? ` ${styles.statusDotWarning}`
                        : installedEntry?.enabled
                          ? ` ${styles.statusDotInstalled}`
                          : ''
                    }`}
                  />
                  <span>
                    {installedEntry
                      ? isTrustPaused
                        ? trustState?.driftReason
                          ? t('plugins.trust.pausedStatusReview', undefined, 'Paused · Review required')
                          : t('plugins.trust.pausedStatusRequired', undefined, 'Paused · Trust required')
                        : installedEntry.enabled
                          ? isPlatform
                            ? t('plugins.discover.installedPlatform', undefined, 'Installed · Platform')
                            : t('plugins.discover.installedProject', undefined, 'Installed · Project')
                          : t('plugins.common.disabled', undefined, 'Disabled')
                      : inventoryLoading
                        ? t('plugins.common.loading', undefined, 'Checking…')
                        : inventoryError
                          ? t('plugins.discover.statusUnavailable', undefined, 'Status unavailable')
                          : t('plugins.detail.statusAvailable', undefined, 'Available')}
                  </span>
                </span>
                {shadowsPlatform && (
                  <div className={styles.factSubtleNote}>
                    {t('plugins.installed.overridesPlatform', undefined, 'Overrides platform')}
                  </div>
                )}
              </dd>
            </div>

            <div className={styles.fact}>
              <dt>{t('plugins.detail.packageIdentity', undefined, 'Package ID')}</dt>
              <dd className={styles.factValueRow}>
                <code>{targetIdentity}</code>
                <UICopyButton value={targetIdentity} size="small" aria-label={t('plugins.detail.copyPluginId', undefined, 'Copy Package ID')} />
              </dd>
            </div>

            {version && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.version', undefined, 'Version')}</dt>
                <dd className={styles.tabularValue}>{`v${version}`}</dd>
              </div>
            )}

            <div className={styles.fact}>
              <dt>{t('plugins.common.source', undefined, 'Source')}</dt>
              <dd>{sourceLabel}</dd>
            </div>

            {shortIntegrity && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.integrity', undefined, 'Integrity')}</dt>
                <dd>
                  <UITooltip title={installedEntry?.integrity}>
                    <code>{shortIntegrity}</code>
                  </UITooltip>
                </dd>
              </div>
            )}

            {declaredLocales && declaredLocales.length > 0 && (
              <div className={styles.fact}>
                <dt>{t('plugins.detail.languages', undefined, 'Languages')}</dt>
                <dd>
                  <div className={styles.langList}>
                    {declaredLocales.map((code) => (
                      <span key={code} className={styles.langBadge}>{code.toUpperCase()}</span>
                    ))}
                  </div>
                </dd>
              </div>
            )}

            {(installedEntry?.author || manifest?.display?.author || registryPkg.data?.authorHandle) && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.publisher', undefined, 'Publisher')}</dt>
                <dd>{installedEntry?.author || manifest?.display?.author || registryPkg.data?.authorHandle}</dd>
              </div>
            )}

            {installedEntry?.license && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.license', undefined, 'License')}</dt>
                <dd>{installedEntry.license}</dd>
              </div>
            )}

            {(safeHomepage || safeRepository) && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.links', undefined, 'Links')}</dt>
                <dd>
                  <div className={styles.factGroup}>
                    {safeHomepage && (
                      <a className={styles.factLink} href={safeHomepage} target="_blank" rel="noopener noreferrer">
                        <UIIcon name="GlobalOutlined" size="sm" />
                        {t('plugins.common.homepage', undefined, 'Homepage')}
                      </a>
                    )}
                    {safeRepository && (
                      <a className={styles.factLink} href={safeRepository} target="_blank" rel="noopener noreferrer">
                        <UIIcon name="LinkOutlined" size="sm" />
                        {t('plugins.common.repository', undefined, 'Repository')}
                      </a>
                    )}
                  </div>
                </dd>
              </div>
            )}
          </dl>

          {manifestEntry && (
            <div className={styles.factFooter}>
              <UIButton
                variant="text"
                size="small"
                icon={<UIIcon name="CodeOutlined" size="sm" />}
                onClick={() => setRawOpen(true)}
                className={styles.manifestJsonButton}
              >
                {t('plugins.detail.viewManifestJson', undefined, 'View manifest JSON')}
              </UIButton>
            </div>
          )}
        </aside>
      </div>

      {installRequest && (
        <MarketplaceInstallDialog request={installRequest} onClose={() => setInstallRequest(null)} />
      )}
      {removing && installedEntry && (
        <MarketplaceRemovalDialog
          request={{
            identity: installedEntry.id,
            name: displayName,
            kind: packageKind,
            scope: isPlatform ? 'platform' : 'project',
            ...(!isPlatform && projectId ? { projectId } : {}),
            ...(isAdapter ? { activeSlots: installedEntry.adapterMeta?.activeSlots ?? [] } : {}),
            ...(shadowsPlatform ? { shadowsPlatform: true } : {}),
          }}
          onClose={() => setRemoving(false)}
        />
      )}
      {manifestEntry && (
        <RawManifestDrawer
          open={rawOpen}
          onClose={() => setRawOpen(false)}
          manifest={manifestEntry.manifest}
          pluginRoot={manifestEntry.pluginRoot}
        />
      )}
      {manifestEntry && (
        <PluginAIAssistantModal
          open={aiOpen}
          onClose={() => setAiOpen(false)}
          pluginId={manifestEntry.pluginId}
          pluginName={displayName}
          onAsk={(question) => sources.plugins.askAboutPlugin(manifestEntry.pluginId, { question })}
        />
      )}
      {installedEntry && (
        <SharePluginModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          packageId={installedEntry.id}
          name={displayName}
          version={version}
          kind={packageKind}
          scope={isPlatform ? 'platform' : 'project'}
          permissions={manifest?.permissions}
          manifest={manifest}
        />
      )}
    </UIPage>
  );
}
