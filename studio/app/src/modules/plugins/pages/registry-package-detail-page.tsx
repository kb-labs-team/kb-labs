import { useState } from 'react';
import styles from '../components/marketplace-detail.module.css';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UICard, UIEmptyState, UIIcon, UIPage, UIPageHeader, UISkeletonDetail, UITabs } from '@kb-labs/studio-ui-kit';
import { usePlatformAdapters, usePlatformPlugins, usePlatformUpdates, useProjectPlugins, type MarketplaceInstalledPackage } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useProjectContext } from '@/providers/project-context-provider';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { MarketplaceBackLink, MarketplacePackageOverview, permissionLabels } from '../components/marketplace-detail-helpers';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { PackageVersionsTab } from '../components/package-versions-tab';
import { PluginMarkdownContent } from '../components/plugin-detail/plugin-markdown-content';
import { canManagePackage } from '../model/marketplace-access';
import { evaluatePlatformCompatibility, getPackageKind } from '../model/marketplace-catalog';

export function RegistryPackageDetailPage() {
  const { locale, t } = useLocale();
  const { handle = '', name = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { marketplaceRegistry, marketplaceInventory, projectPlugins, plugins: pluginsSource, platform } = useDataSources();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { registry } = useRegistryV2();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
  const canInstallAdapter = canManagePackage(auth, 'adapter');
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);
  const pkg = useQuery({ queryKey: ['marketplace', 'registry', handle, name], queryFn: () => marketplaceRegistry.getPackage(handle, name) });
  const trust = useQuery({ queryKey: ['marketplace', 'registry', 'status'], queryFn: () => marketplaceRegistry.getStatus() });
  const platformUpdates = usePlatformUpdates(platform, canViewPlatform);
  const plugins = useProjectPlugins(projectPlugins, pkg.data?.primaryKind === 'plugin' ? projectId : null);
  const platformPlugins = usePlatformPlugins(marketplaceInventory, { enabled: pkg.data?.primaryKind === 'plugin' });
  const adapters = usePlatformAdapters(marketplaceInventory, { enabled: pkg.data?.primaryKind === 'adapter' });
  const gatewayManifests = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => pluginsSource.getPlugins(),
    enabled: pkg.data?.primaryKind === 'plugin',
    staleTime: 30_000,
    retry: false,
  });

  const pkgKind = pkg.data ? getPackageKind(pkg.data.primaryKind) : null;
  const localizedDisplay = pkg.data && pkgKind === 'plugin' && locale !== 'en'
    ? manifestI18n[pkg.data.meta.identity]?.manifest?.display
    : undefined;
  useMarketplaceVisit(localizedDisplay?.name || pkg.data?.meta.name, pkg.data ? pkg.data.primaryKind + ':' + pkg.data.meta.identity : undefined,
    registry.plugins.find(item => item.pluginId === pkg.data?.meta.identity)?.menus?.find(menu => !menu.parentId)?.icon);

  if (pkg.isLoading) return <UIPage className={styles.page}><UISkeletonDetail variant="page" /></UIPage>;
  if (pkg.isError || !pkg.data) return <UIPage className={styles.page}><UIEmptyState title={t('plugins.detail.packageUnavailable', undefined, 'Package unavailable')} description={pkg.error?.message ?? t('plugins.detail.registryNotFound', undefined, 'Registry package not found.')} /><UIButton onClick={() => { void pkg.refetch(); }}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton><MarketplaceBackLink /></UIPage>;

  const item = pkg.data;
  const kind = getPackageKind(item.primaryKind);
  const displayName = localizedDisplay?.name || item.meta.name;
  const displayDescription = localizedDisplay?.description || item.meta.description;
  const mergedPlugins = new Map<string, MarketplaceInstalledPackage>();
  for (const entry of platformPlugins.data ?? []) {
    mergedPlugins.set(entry.id, entry);
  }
  for (const entry of plugins.data ?? []) {
    mergedPlugins.set(entry.id, entry);
  }
  const installed = kind === 'plugin'
    ? mergedPlugins.get(item.meta.identity)
    : adapters.data?.find((entry) => entry.id === item.meta.identity);
  const installedPath = kind ? `/marketplace/installed/${kind}/${encodeURIComponent(item.meta.identity)}` : undefined;
  const installedManifest = kind === 'plugin'
    ? gatewayManifests.data?.manifests.find((entry) => entry.pluginId === item.meta.identity)
    : undefined;
  const previousPermissions = installed
    ? (installedManifest ? permissionLabels(installedManifest.manifest.permissions) : [])
    : undefined;
  const hasUpdate = Boolean(
    installed && installed.version && item.meta.version && installed.version !== item.meta.version,
  );
  const page = kind === 'plugin' && installed?.enabled
    ? registry.plugins.find((entry) => entry.pluginId === item.meta.identity)?.pages.find((entry) => !entry.route.includes(':'))
    : undefined;
  const inventoryReady = kind === 'plugin'
    ? (Boolean(projectId) ? plugins.isSuccess : true) && platformPlugins.isSuccess
    : adapters.isSuccess;
  const kindLabel = kind === 'plugin'
    ? t('plugins.kind.plugin', undefined, 'Plugin')
    : kind === 'adapter'
      ? t('plugins.kind.adapter', undefined, 'Adapter')
      : item.primaryKind;
  const installKindLabel = kind === 'plugin'
    ? 'plugin'
    : kind === 'adapter'
      ? 'adapter'
      : 'package';
  const currentPlatformVersion = trust.data?.platformVersion ?? platformUpdates.data?.currentVersion;
  const compatibilityIssue = evaluatePlatformCompatibility(item.meta.compatibility, currentPlatformVersion);
  const localizedInstallKind = kind === 'plugin'
    ? t('plugins.kind.plugin', undefined, 'plugin').toLowerCase()
    : kind === 'adapter'
      ? t('plugins.kind.adapter', undefined, 'adapter').toLowerCase()
      : t('plugins.kind.package', undefined, 'package');

  return (
    <UIPage className={styles.page}>
      <MarketplaceBackLink />
      <UIPageHeader title={displayName} description={displayDescription}
        actions={
          <>
            {page && <UIButton variant="primary" onClick={() => navigate(page.route)}>{t('plugins.common.open', undefined, 'Open')}</UIButton>}
            {installed && installedPath && (
              <UIButton variant={page ? 'default' : 'primary'} onClick={() => navigate(installedPath)}>{t('plugins.common.manage', undefined, 'Manage')}</UIButton>
            )}
            {(!installed || hasUpdate) && (
              <UIButton
                variant={installed || page ? 'default' : 'primary'}
                disabled={!kind || !inventoryReady || !trust.data?.trustedInstallAvailable || !canManagePackage(auth, kind) || Boolean(compatibilityIssue)}
                onClick={() => {
                  if (!kind) return;
                  setRequest({
                    kind,
                    identity: item.meta.identity,
                    name: displayName,
                    version: item.meta.version,
                    permissions: item.meta.permissions,
                    ...(previousPermissions !== undefined ? { previousPermissions } : {}),
                    ...(compatibilityIssue ? { compatibilityIssue } : {}),
                    source: 'registry',
                    trusted: trust.data?.trustedInstallAvailable,
                  });
                }}
              >
                {hasUpdate
                  ? t('plugins.detail.updateKind', { kind: locale === 'en' ? installKindLabel : localizedInstallKind }, 'Update {kind}')
                  : t('plugins.detail.installKind', { kind: locale === 'en' ? installKindLabel : localizedInstallKind }, 'Install {kind}')}
              </UIButton>
            )}
          </>
        }
        tabs={<UITabs items={[
          { key: 'overview', label: t('plugins.common.overview', undefined, 'Overview'), children: <MarketplacePackageOverview facts={[
            { label: t('plugins.detail.packageIdentity', undefined, 'Package identity'), value: <code>{item.meta.identity}</code> },
            { label: t('plugins.common.publisher', undefined, 'Publisher'), value: item.authorHandle },
            { label: t('plugins.common.version', undefined, 'Version'), value: item.meta.version },
            { label: t('plugins.common.kind', undefined, 'Kind'), value: kindLabel },
          ]}>
            <PluginMarkdownContent plain stripHeader={{ title: item.meta.name, id: item.meta.identity }} content={item.meta.readme ?? null} loading={false} error={null} emptyText={t('plugins.detail.noReadme', undefined, 'No README supplied.')} />
          </MarketplacePackageOverview> },
          { key: 'permissions', label: t('plugins.common.permissions', undefined, 'Permissions'), children: <UICard title={t('plugins.detail.declaredPermissions', undefined, 'Declared permissions')}>
            {item.meta.permissions?.length ? <ul>{item.meta.permissions.map((permission) => <li key={permission}>{permission}</li>)}</ul> : t('plugins.detail.noPermissionsDeclared', undefined, 'No permissions declared.')}
          </UICard> },
          { key: 'versions', label: t('plugins.common.versions', undefined, 'Versions'), children: (
            <PackageVersionsTab
              packageId={item.meta.identity}
              packageName={displayName}
              kind={kind === 'adapter' ? 'adapter' : 'plugin'}
              scope={installed?.scope ?? (kind === 'adapter' ? 'platform' : 'project')}
              projectId={projectId}
              installedVersion={installed?.version}
              installedSource={installed?.source}
              installedPinRevision={installed?.pinRevision}
              isLocalLink={Boolean(installed && (installed.source === 'local' || installed.link))}
              stableVersion={item.stableVersion}
              channels={item.channels}
              deprecated={item.deprecated}
              deprecateMessage={item.deprecateMessage}
              trust={item.trust}
              trustedInstallAvailable={trust.isSuccess && trust.data?.trustedInstallAvailable === true}
              inventoryReady={inventoryReady}
              canMutate={Boolean(kind && canManagePackage(auth, kind))}
              versions={item.versions}
              historyStatus="ready"
              permissionDiffUnavailable={Boolean((installed && !installedManifest) || !Array.isArray(item.meta.permissions))}
              onRefresh={async () => {
                await Promise.all([
                  pkg.refetch(),
                  ...(kind === 'plugin' ? [plugins.refetch(), platformPlugins.refetch()] : [adapters.refetch()]),
                ]);
              }}
              onMutationSuccess={() => {
                void queryClient.invalidateQueries({ queryKey: ['marketplace'] });
                void queryClient.invalidateQueries({ queryKey: ['projectPlugins'] });
                void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
              }}
            />
          ) },
        ]} />}>
        {compatibilityIssue && (
          <UIAlert
            variant="warning"
            showIcon
            message={compatibilityIssue.requiredRange
              ? t('plugins.discover.incompatibleRange', { range: compatibilityIssue.requiredRange }, 'Requires platform {range}')
              : t('plugins.discover.incompatibleGeneric', undefined, 'Incompatible with platform')}
            description={compatibilityIssue.reason
              ?? (compatibilityIssue.requiredRange && compatibilityIssue.currentVersion
                ? t(
                  'plugins.detail.incompatibleBannerDesc',
                  { range: compatibilityIssue.requiredRange, current: compatibilityIssue.currentVersion },
                  'This package requires platform {range}, but this installation is running v{current}. Update the platform before installing.',
                )
                : t(
                  'plugins.detail.incompatibleBannerTitle',
                  undefined,
                  'This package is not compatible with the current platform version.',
                ))}
            action={canViewPlatform ? (
              <UIButton size="small" onClick={() => navigate('/admin/updates')}>
                {t('plugins.detail.openPlatformUpdates', undefined, 'Platform updates')}
              </UIButton>
            ) : undefined}
          />
        )}
        {trust.data?.trustedInstallAvailable === false && <UIAlert variant="warning" message={t('plugins.detail.installUnavailable', undefined, 'Installation unavailable')} description={t('plugins.detail.trustedRegistryRequired', undefined, 'A trusted Registry URL and signing key are required.')} showIcon />}
        {trust.isError && <UIAlert variant="warning" message={t('plugins.detail.installUnavailable', undefined, 'Installation unavailable')} description={t('plugins.detail.trustedRegistryVerifyFailed', undefined, 'The host could not verify its trusted Registry configuration.')} showIcon />}
        {kind === 'adapter' && !canInstallAdapter && <UIAlert variant="warning" message={t('plugins.detail.platformWriteRequired', undefined, 'Platform write permission is required to install adapters.')} showIcon />}
        {kind === 'plugin' && !canManagePackage(auth, kind) && <UIAlert variant="warning" message={t('plugins.detail.pluginWriteRequired', undefined, 'Plugin write permission is required to install plugins.')} showIcon />}
        {(plugins.isError || adapters.isError) && <UIAlert variant="error" message={t('plugins.detail.installedUnavailable', undefined, 'Installed inventory unavailable')} description={t('plugins.detail.retryBeforeInstalling', undefined, 'Retry before installing.')} showIcon />}
        {(plugins.isError || adapters.isError) && <UIButton onClick={() => { void (kind === 'plugin' ? plugins.refetch() : adapters.refetch()); }}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>}
      </UIPageHeader>
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
    </UIPage>
  );
}
