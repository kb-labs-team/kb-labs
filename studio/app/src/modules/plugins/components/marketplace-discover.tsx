import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KBError,
  useMcpCatalog,
  usePlatformAdapters,
  usePlatformMcpServers,
  usePlatformPlugins,
  usePlatformUpdates,
  useProjectPlugins,
  useUpdateProjectPlugin,
  type MarketplaceInstalledPackage,
  type PlatformMcpCatalogEntry,
} from '@kb-labs/studio-data-client';
import { UIAlert, UIButton, UIIcon, UIMessage, UISkeletonCards, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { getCsrfHeaders } from '@/auth/http-client';
import { canManageInstalledPackage, canManagePackage, canWritePlatformMcp, canWriteProjectMcp } from '../model/marketplace-access';
import { evaluatePackageTrustState, useManifestPermissionFingerprints, useMarketplaceTrustStore } from '../model/marketplace-trust';
import {
  evaluatePlatformCompatibility,
  filterCatalogItems,
  gatewayCatalogItems,
  getKindDescriptor,
  installedPluginCatalogItems,
  isUpdateAvailable,
  mcpDetailPath,
  packageDetailPath,
  registryCatalogItems,
  resolveRegistrySummaryIdentity,
  type CatalogItem,
  type KindFilter,
  type PackageSurface,
  type SourceFilter,
} from '../model/marketplace-catalog';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';
import { McpCatalogConnectDrawer } from './mcp-catalog-connect-drawer';
import { permissionLabels } from '../model/marketplace-permissions';
import { PackageMark, resolvePackageIcon } from './marketplace-package-row';
import styles from './marketplace.module.css';

function isNonRetryableSourceError(error: unknown): error is KBError {
  return error instanceof KBError && (error.envelope?.retryable === false || error.status === 400);
}

function SourceError({ name, error, retry }: { name: string; error?: unknown; retry: () => void }) {
  const { t } = useLocale();
  const nonRetryable = isNonRetryableSourceError(error);
  const hint = error instanceof KBError ? error.hint : undefined;
  return (
    <div className={styles.sourceError} role="alert">
      <div className={styles.sourceErrorBody}>
        <span className={styles.sourceErrorTitle}>
          {nonRetryable
            ? error.message || t('plugins.discover.sourceConfigError', { name }, '{name} configuration error')
            : t('plugins.discover.sourceUnavailable', { name }, '{name} unavailable')}
        </span>
        {hint && <span className={styles.sourceErrorHint}>{hint}</span>}
      </div>
      {!nonRetryable && (
        <UIButton size="small" variant="text" onClick={retry}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>
      )}
    </div>
  );
}

export function MarketplaceDiscover({ query, kind, source, returnTo, onResultCountChange }: {
  query: string;
  kind: KindFilter;
  source: SourceFilter;
  returnTo: string;
  onResultCountChange?: (count: number | null) => void;
}) {
  const { locale, t } = useLocale();
  const sources = useDataSources();
  const auth = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const { registry: studioRegistry } = useRegistryV2();
  const installedPlugins = useProjectPlugins(sources.projectPlugins, projectId);
  const installedPlatformPlugins = usePlatformPlugins(sources.marketplaceInventory);
  const installedAdapters = usePlatformAdapters(sources.marketplaceInventory);
  const platformUpdates = usePlatformUpdates(sources.platform, getStudioAccess(auth).canViewPlatform);
  const trustQuery = useMarketplaceTrustStore();
  const updatePlugin = useUpdateProjectPlugin(sources.projectPlugins, projectId);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [registryBlockedError, setRegistryBlockedError] = useState<KBError | null>(null);
  const [registryQuery, setRegistryQuery] = useState(query.trim());

  useEffect(() => {
    setRegistryBlockedError(null);
  }, [source]);
  useEffect(() => {
    if (registryBlockedError) return;
    const timer = setTimeout(() => setRegistryQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query, registryBlockedError]);

  const gateway = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => sources.plugins.getPlugins(),
    enabled: source !== 'registry',
    retry: false,
    staleTime: 30_000,
  });
  const status = useQuery({
    queryKey: ['marketplace', 'registry', 'status'],
    queryFn: () => sources.marketplaceRegistry.getStatus(),
    enabled: source !== 'gateway' && !registryBlockedError,
    retry: false,
    staleTime: 30_000,
  });
  const { fingerprints: permFingerprints, manifestIds } = useManifestPermissionFingerprints(gateway.data?.manifests);
  const registryNotConfigured = status.data?.configured === false;
  const registry = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', registryQuery],
    queryFn: () => sources.marketplaceRegistry.listPackages(registryQuery),
    placeholderData: keepPreviousData,
    enabled: source !== 'gateway' && !registryBlockedError && !status.isLoading && !registryNotConfigured,
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (registry.isError && isNonRetryableSourceError(registry.error)) {
      setRegistryBlockedError(registry.error);
    }
  }, [registry.isError, registry.error]);

  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);
  const [selectedMcpEntry, setSelectedMcpEntry] = useState<PlatformMcpCatalogEntry | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const showMcpCatalog = (kind === 'all' || kind === 'mcp-server') && source !== 'gateway' && source !== 'registry';
  const mcpCatalog = useMcpCatalog(sources.platform, query.trim() || undefined, showMcpCatalog);
  const mcpServersQuery = usePlatformMcpServers(
    showMcpCatalog ? sources.platform : undefined,
    projectId ? 'project' : 'platform',
    projectId,
  );
  const mcpEntries = showMcpCatalog ? (mcpCatalog.data?.entries ?? []) : [];
  const connectedMcpById = new Map(
    (mcpServersQuery.data?.effectiveServers ?? mcpServersQuery.data?.servers ?? []).map((server) => [
      server.catalogId || server.id,
      server,
    ]),
  );
  const localizeItem = (item: CatalogItem): CatalogItem => {
    if (locale === 'en' || item.kind !== 'plugin') {
      return item;
    }
    const overlay = manifestI18n[item.identity]?.manifest?.display;
    if (!overlay?.name && !overlay?.description) {
      return item;
    }
    return {
      ...item,
      ...(overlay.name ? { name: overlay.name } : {}),
      ...(overlay.description ? { description: overlay.description } : {}),
    };
  };

  const projectPluginMap = new Map<string, MarketplaceInstalledPackage>();
  for (const item of installedPlugins.data ?? []) {
    if (item.scope !== 'platform') {
      projectPluginMap.set(item.id, item);
    }
  }
  const platformPluginMap = new Map<string, MarketplaceInstalledPackage>();
  for (const item of installedPlatformPlugins.data ?? []) {
    platformPluginMap.set(item.id, item);
  }
  for (const item of installedPlugins.data ?? []) {
    if (item.scope === 'platform' && !platformPluginMap.has(item.id)) {
      platformPluginMap.set(item.id, item);
    }
  }
  const mergedPlugins = new Map<string, MarketplaceInstalledPackage>();
  for (const [id, item] of platformPluginMap) {
    mergedPlugins.set(id, item);
  }
  for (const [id, item] of projectPluginMap) {
    mergedPlugins.set(id, item);
  }

  const activeRegistryError = registryNotConfigured
    ? null
    : (registryBlockedError ?? (registry.isError ? registry.error : null));
  const gatewayItems = source !== 'registry' ? gatewayCatalogItems(gateway.data?.manifests ?? []) : [];
  const registryItems = source !== 'gateway' && !registryBlockedError && !registryNotConfigured
    ? registryCatalogItems(registry.data ?? [])
    : [];
  const existingIds = new Set<string>([
    ...gatewayItems.map(item => item.identity),
    ...registryItems.map(item => item.identity),
  ]);
  const rawItems = kind === 'mcp-server' ? [] : [
    ...gatewayItems,
    ...registryItems,
    ...(source !== 'registry' ? installedPluginCatalogItems(mergedPlugins.values(), existingIds) : []),
  ].map(localizeItem);

  const items = filterCatalogItems(rawItems, query, kind, source);
  const packagesLoading = kind !== 'mcp-server' && (
    (source !== 'registry' && (gateway.isLoading || (Boolean(projectId) && installedPlugins.isLoading)))
    || (source !== 'gateway' && !registryBlockedError && (status.isLoading || (!registryNotConfigured && registry.isLoading)))
  );
  const mcpLoading = showMcpCatalog && mcpCatalog.isLoading;
  const loading = packagesLoading || mcpLoading;
  const showGroupHeaders = kind === 'all'
    && (mcpEntries.length > 0 || mcpLoading)
    && (items.length > 0 || packagesLoading);
  const trusted = status.data?.trustedInstallAvailable === true;
  const currentPlatformVersion = status.data?.platformVersion ?? platformUpdates.data?.currentVersion;

  useEffect(() => {
    onResultCountChange?.(loading ? null : items.length + mcpEntries.length);
  }, [loading, items.length, mcpEntries.length, onResultCountChange]);

  const surfaceLabel = (surface: PackageSurface): string => {
    if (surface === 'Studio') return t('plugins.discover.surfaceStudio', undefined, 'Studio');
    if (surface === 'CLI') return t('plugins.discover.surfaceCli', undefined, 'CLI');
    if (surface === 'REST') return t('plugins.discover.surfaceRest', undefined, 'REST');
    return t('plugins.discover.surfaceWorkflows', undefined, 'Workflows');
  };

  function itemState(item: CatalogItem) {
    const projectEntry = item.kind === 'plugin' ? projectPluginMap.get(item.identity) : undefined;
    const platformEntry = item.kind === 'plugin' ? platformPluginMap.get(item.identity) : undefined;
    const installedBoth = Boolean(projectEntry && platformEntry);
    const entry = item.kind === 'plugin'
      ? (projectEntry ?? platformEntry)
      : installedAdapters.data?.find(candidate => candidate.id === item.identity);
    const targetStableVersion = item.source === 'registry' ? item.stableVersion : item.version;
    const projectOutdated = Boolean(
      projectEntry
      && !(projectEntry.source === 'local' || projectEntry.link)
      && targetStableVersion
      && isUpdateAvailable(projectEntry.version, targetStableVersion),
    );
    const platformOutdated = Boolean(
      platformEntry
      && !(platformEntry.source === 'local' || platformEntry.link)
      && targetStableVersion
      && isUpdateAvailable(platformEntry.version, targetStableVersion),
    );
    const updateEntry = projectOutdated ? projectEntry : (platformOutdated ? platformEntry : undefined);
    const isLocalLink = Boolean(entry && (entry.source === 'local' || entry.link));
    const registered = item.kind === 'plugin' ? studioRegistry.plugins.find(plugin => plugin.pluginId === item.identity) : undefined;
    const page = entry?.enabled ? registered?.pages.find(p => !p.route.includes(':')) : undefined;
    const icon = resolvePackageIcon(item.icon, registered?.menus[0]?.icon, registered?.pages[0]?.icon);
    const permitted = canManagePackage(auth, item.kind);
    const scopeTarget = updateEntry ?? entry;
    const canManageEntry = scopeTarget
      ? canManageInstalledPackage(auth, item.kind, scopeTarget.scope === 'platform' || item.kind === 'adapter' ? 'platform' : 'project')
      : false;
    const inventoryLoading = item.kind === 'plugin'
      ? (Boolean(projectId) && installedPlugins.isLoading) || installedPlatformPlugins.isLoading
      : installedAdapters.isLoading;
    const available = item.kind === 'plugin'
      ? (Boolean(projectId) ? installedPlugins.isSuccess : true) && installedPlatformPlugins.isSuccess
      : installedAdapters.isSuccess;
    const detailHref = item.source === 'registry'
      ? `${item.detailPath}?returnTo=${encodeURIComponent(returnTo)}`
      : packageDetailPath(item.identity, returnTo);
    return { entry, updateEntry, installedBoth, isLocalLink, targetStableVersion, page, icon, permitted, canManageEntry, inventoryLoading, available, detailHref };
  }

  async function handleUpdate(item: CatalogItem) {
    if (updatingId || item.kind !== 'plugin') return;
    const entry = mergedPlugins.get(item.identity);
    const isPlatformScope = entry?.scope === 'platform';
    if (!isPlatformScope && !projectId) return;
    setUpdatingId(item.identity);
    const opKey = `marketplace:update:${isPlatformScope ? 'platform' : projectId}:${item.identity}`;
    UIMessage.open({
      key: opKey,
      type: 'loading',
      content: t('plugins.updates.updatingToast', { name: item.name, version: item.version }, 'Updating {name} to v{version}…'),
      duration: 0,
    });
    try {
      if (isPlatformScope) {
        const res = await fetch('/api/v1/marketplace/packages/update', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
          body: JSON.stringify({ scope: 'platform', packageIds: [item.identity] }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
          throw new Error(body?.error?.message ?? `Update failed (${res.status})`);
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] }),
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'registry', 'catalog', 'updates'] }),
          queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] }),
        ]);
      } else {
        await updatePlugin.mutateAsync(item.identity);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['marketplace', 'registry', 'catalog', 'updates'] }),
          queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] }),
        ]);
      }
      UIMessage.open({
        key: opKey,
        type: 'success',
        content: t('plugins.discover.updatedToast', { name: item.name, version: item.version }, 'Updated {name} to v{version}'),
      });
    } catch {
      UIMessage.open({
        key: opKey,
        type: 'error',
        content: t('plugins.discover.updateError', { name: item.name }, 'Could not update {name}. Try again.'),
      });
    } finally {
      setUpdatingId(null);
    }
  }

  function resolveInstalledPermissions(item: CatalogItem): string[] | undefined {
    const descriptor = getKindDescriptor(item.kind);
    const inventory = descriptor.targetScope === 'project' ? installedPlugins : installedAdapters;
    const entry = inventory.data?.find(installed => installed.id === item.identity);
    if (!entry) return undefined;
    if (item.kind === 'plugin' && item.source !== 'gateway') {
      const manifestEntry = gateway.data?.manifests.find(
        m => m.pluginId === item.identity && Boolean(entry.version) && m.manifest.version === entry.version,
      );
      if (manifestEntry) return permissionLabels(manifestEntry.manifest.permissions);
    }
    return [];
  }

  async function install(item: CatalogItem) {
    if (reviewing) return;
    setReviewError(null);
    const previousPermissions = resolveInstalledPermissions(item);
    if (item.source === 'registry') {
      const summary = registry.data?.find(entry => (
        item.registryHandle && item.registryName
          ? entry.handle === item.registryHandle && entry.name === item.registryName
          : resolveRegistrySummaryIdentity(entry) === item.identity
      ));
      if (!summary) return;
      setReviewing(item.identity);
      try {
        const pkg = await queryClient.fetchQuery({
          queryKey: ['marketplace', 'registry', summary.handle, summary.name],
          queryFn: () => sources.marketplaceRegistry.getPackage(summary.handle, summary.name),
        });
        const targetVersion = item.stableVersion ?? pkg.stableVersion ?? pkg.channels?.stable?.version ?? pkg.meta.version;
        const targetEntry = item.kind === 'plugin' ? (projectPluginMap.get(item.identity) ?? platformPluginMap.get(item.identity)) : undefined;
        setRequest({
          kind: item.kind,
          identity: pkg.meta.identity,
          name: item.name,
          version: targetVersion,
          source: 'registry',
          trusted,
          ...(targetEntry ? { isUpdate: true } : {}),
          ...(pkg.meta.permissions ? { permissions: pkg.meta.permissions } : {}),
          ...(previousPermissions !== undefined ? { previousPermissions } : {}),
          ...(() => {
            const compatibilityIssue = evaluatePlatformCompatibility(pkg.meta.compatibility ?? item.compatibility, currentPlatformVersion);
            return compatibilityIssue ? { compatibilityIssue } : {};
          })(),
        });
      } catch {
        setReviewError(t('plugins.discover.reviewLoadError', undefined, 'Could not load package details for installation review.'));
      } finally {
        setReviewing(null);
      }
      return;
    }
    const compatibilityIssue = evaluatePlatformCompatibility(item.compatibility, currentPlatformVersion);
    setRequest({
      kind: item.kind, identity: item.identity, name: item.name, version: item.version, source: item.source,
      ...(item.permissions ? { permissions: item.permissions } : {}),
      ...(previousPermissions !== undefined ? { previousPermissions } : {}),
      ...(compatibilityIssue ? { compatibilityIssue } : {}),
    });
  }

  const pluginInventoryError = Boolean(projectId) && installedPlugins.isError
    ? installedPlugins.error
    : installedPlatformPlugins.isError
      ? installedPlatformPlugins.error
      : null;

  return (
    <section className={styles.section} aria-label={t('plugins.discover.regionAria', undefined, 'Discover packages')}>
      {pluginInventoryError && (
        <SourceError
          name={Boolean(projectId) && installedPlugins.isError
            ? t('plugins.installed.projectPluginsTitle', undefined, 'Project plugins')
            : t('plugins.installed.platformPluginsTitle', undefined, 'Platform plugins')}
          error={pluginInventoryError}
          retry={() => {
            if (projectId && installedPlugins.isError) { void installedPlugins.refetch(); }
            if (installedPlatformPlugins.isError) { void installedPlatformPlugins.refetch(); }
          }}
        />
      )}
      {source !== 'registry' && gateway.isError && (
        <SourceError
          name={t('plugins.source.localInstallation', undefined, 'Available on this installation')}
          error={gateway.error}
          retry={() => { void gateway.refetch(); }}
        />
      )}
      {source !== 'gateway' && registryNotConfigured && (
        <p className={styles.notice} role="status">
          {t(
            'plugins.discover.registryNotConfiguredNotice',
            undefined,
            'Marketplace Registry is not configured — showing packages available on this installation. Configure marketplace.sources with kb config to browse Registry packages.',
          )}
        </p>
      )}
      {source !== 'gateway' && activeRegistryError && (
        <SourceError
          name={t('plugins.source.registry', undefined, 'Registry')}
          error={activeRegistryError}
          retry={() => { setRegistryBlockedError(null); void registry.refetch(); }}
        />
      )}
      {source !== 'gateway' && !registryNotConfigured && !registryBlockedError && registry.isSuccess && !status.isLoading && !trusted && (
        <p className={styles.notice}>
          {t('plugins.discover.registryTrustNotice', undefined, 'Registry installation requires a trusted Registry URL and signing key on this host.')}
        </p>
      )}
      {reviewError && <UIAlert variant="error" message={reviewError} showIcon />}
      {(packagesLoading && mcpLoading) || (loading && mcpEntries.length === 0 && items.length === 0) ? (
        <UISkeletonCards
          count={6}
          columns={3}
          avatar
          lines={2}
          footer
          label={t('plugins.discover.loading', undefined, 'Loading packages…')}
        />
      ) : (
        <>
          {!loading && items.length === 0 && mcpEntries.length === 0 && (
            <div className={styles.empty}>
              {query
                ? t('plugins.discover.emptySearch', undefined, 'No packages match your search.')
                : source === 'gateway'
                  ? t('plugins.discover.emptyGateway', undefined, 'No local installation packages found')
                  : source === 'registry'
                    ? t('plugins.discover.emptyRegistry', undefined, 'No Registry packages found')
                    : gateway.isSuccess && (!registry.isSuccess || registryBlockedError)
                      ? t('plugins.discover.emptyGateway', undefined, 'No local installation packages found')
                      : t('plugins.discover.emptyDefault', undefined, 'No packages found')}
            </div>
          )}
          {(mcpLoading || mcpEntries.length > 0) && (
            <div className={styles.discoverGroup}>
              {showGroupHeaders && (
                <div className={styles.sectionHeader}>
                  <div className={styles.sectionTitleGroup}>
                    <h2>{t('plugins.kind.mcpServers', undefined, 'MCP servers')}</h2>
                    {!mcpLoading && (
                      <span className={styles.sectionCount}>{mcpEntries.length}</span>
                    )}
                  </div>
                </div>
              )}
              {mcpLoading ? (
                <UISkeletonCards
                  count={3}
                  columns={3}
                  avatar
                  lines={2}
                  footer
                  label={t('plugins.installed.mcpLoading', undefined, 'Loading MCP servers…')}
                />
              ) : (
                <div className={styles.grid} aria-label={t("plugins.mcpCatalog.regionAria", undefined, "MCP servers catalog")}>
          {mcpEntries.map((entry) => {
            const canWrite = canWriteProjectMcp(auth) || canWritePlatformMcp(auth);
            const localizedDesc = t(`plugins.mcpCatalog.curated.${entry.id}`, undefined, entry.description);
            const sourceLabel = entry.sourceId === "curated"
              ? t("plugins.mcpCatalog.sourceCurated", undefined, entry.sourceLabel)
              : entry.sourceLabel;
            const connected = connectedMcpById.get(entry.id);
            const detailHref = mcpDetailPath(entry.id, returnTo);
            const connectedSource = connected && "source" in connected ? connected.source : undefined;
            const footerOrigin = connected
              ? connectedSource === "platform"
                ? t("plugins.mcpDetail.connectedPlatform", undefined, "Connected · Platform")
                : connectedSource === "user"
                  ? t("plugins.mcpDetail.connectedPersonal", undefined, "Connected · Personal")
                  : t("plugins.mcpDetail.connectedProject", undefined, "Connected · Project")
              : [
                  entry.transport.toUpperCase(),
                  entry.auth.type === "oauth" ? "OAuth 2.1" : null,
                  sourceLabel,
                ].filter(Boolean).join(" · ");
            return (
              <article className={styles.card} key={`mcp:${entry.id}`}>
                <div className={styles.cardHeader}>
                  <PackageMark kind="mcp-server" name={entry.name} identity={entry.id} icon="plug" />
                  <div className={styles.cardTitleStack}>
                    <div className={styles.cardTitleBlock}>
                      <Link className={styles.name} to={detailHref}>
                        {entry.name}
                      </Link>
                      {kind === "all" && <span className={styles.kindTag}>{t("plugins.kind.mcpServer", undefined, "MCP server")}</span>}
                    </div>
                    <span className={styles.cardSurfaces}>
                      {[
                        entry.transport.toUpperCase(),
                        entry.auth.type === "oauth" ? "OAuth 2.1" : null,
                      ].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                </div>
                <p className={styles.description}>{localizedDesc}</p>
                <div className={styles.cardFooter}>
                  <div className={styles.cardStatus}>
                    {connected && <span className={styles.statusDotInstalled} aria-hidden="true" />}
                    <UITooltip title={entry.url}>
                      <span className={`${styles.cardOrigin} ${styles.cardInteractive}`}>{footerOrigin}</span>
                    </UITooltip>
                  </div>
                  <div className={styles.actions}>
                    {connected ? (
                      <span className={styles.cardArrow} aria-hidden="true">
                        <UIIcon name="arrow-right" size="xs" />
                      </span>
                    ) : (
                      <UIButton
                        size="small"
                        variant={canWrite ? "primary" : "default"}
                        onClick={() => setSelectedMcpEntry(entry)}
                      >
                        {canWrite
                          ? t("plugins.mcpCatalog.connectOnly", undefined, "Connect")
                          : t("plugins.mcpCatalog.requestForProject", undefined, "Request for project")}
                      </UIButton>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
                </div>
              )}
            </div>
          )}

          {(packagesLoading || items.length > 0) && (
            <div className={styles.discoverGroup}>
              {showGroupHeaders && (
                <div className={styles.sectionHeader}>
                  <div className={styles.sectionTitleGroup}>
                    <h2>{t('plugins.discover.sectionPackages', undefined, 'Plugins & adapters')}</h2>
                    {!packagesLoading && (
                      <span className={styles.sectionCount}>{items.length}</span>
                    )}
                  </div>
                </div>
              )}
              {packagesLoading ? (
                <UISkeletonCards
                  count={6}
                  columns={3}
                  avatar
                  lines={2}
                  footer
                  label={t('plugins.discover.loading', undefined, 'Loading packages…')}
                />
              ) : (
                <div className={styles.grid}>
          {items.map(item => {
            const state = itemState(item);
            const kindLabel = item.kind === "plugin"
              ? t("plugins.kind.plugin", undefined, "Plugin")
              : t("plugins.kind.adapter", undefined, "Adapter");
            // Compare against non-yanked stable channel pointer per inventory scope independently.
            const targetStableVersion = state.targetStableVersion;
            const isOutdated = Boolean(
              state.available
              && state.updateEntry
              && item.kind === "plugin"
              && targetStableVersion,
            );
            // Platform Registry updates cannot be sent through the project-scoped install dialog.
            const canUpdate = isOutdated && state.canManageEntry && !(item.source === "registry" && state.updateEntry?.scope === "platform");
            const originLabel = item.source === "gateway"
              ? t("plugins.source.localInstallation", undefined, "Available on this installation")
              : item.publisher || t("plugins.source.registry", undefined, "Registry");
            const statusText = state.entry
              ? state.isLocalLink
                ? t("plugins.discover.installedLocalLink", undefined, "Local link")
                : state.entry.enabled === false
                  ? t("plugins.common.disabled", undefined, "Disabled")
                  : state.installedBoth
                    ? t("plugins.discover.installedBoth", undefined, "Installed · Project + Platform")
                    : state.entry.scope === "platform" && !state.canManageEntry
                      ? t("plugins.installed.platformManaged", undefined, "Platform-managed")
                      : state.entry.scope === "platform"
                        ? t("plugins.discover.installedPlatform", undefined, "Installed · Platform")
                        : t("plugins.discover.installedProject", undefined, "Installed · Project")
              : originLabel;

            const compatibilityIssue = evaluatePlatformCompatibility(item.compatibility, currentPlatformVersion);
            const showCompatibilityWarning = Boolean(compatibilityIssue && (!state.entry || canUpdate));
            const hasManifest = item.kind === 'plugin' && manifestIds.has(item.identity);
            const computedPermFp = hasManifest ? permFingerprints[item.identity] : undefined;
            const trustState = state.entry
              ? evaluatePackageTrustState({
                  entry: state.entry,
                  kind: item.kind === 'adapter' ? 'adapter' : 'plugin',
                  scope: state.entry.scope === 'platform' || item.kind === 'adapter' ? 'platform' : 'project',
                  projectId,
                  version: state.entry.version || item.version,
                  trustStore: trustQuery.data,
                  ...(hasManifest && computedPermFp !== undefined ? { hasManifest: true, computedPermFp } : {}),
                })
              : null;
            const showTrustWarning = Boolean(state.entry && state.entry.enabled !== false && trustState?.needsTrust);
            const trustBadgeLabel = trustState?.driftReason
              ? t('plugins.trust.badgeReview', undefined, 'Review required')
              : t('plugins.trust.badgeRequired', undefined, 'Trust required');
            const trustTooltip = t(
              'plugins.trust.pausedTooltip',
              undefined,
              'Execution and Studio UI are paused until trust is approved. Open to review permissions.',
            );
            const compatibilityLabel = compatibilityIssue?.requiredRange
              ? t('plugins.discover.incompatibleRange', { range: compatibilityIssue.requiredRange }, 'Requires platform {range}')
              : t('plugins.discover.incompatibleGeneric', undefined, 'Incompatible with platform');
            const compatibilityTooltip = compatibilityIssue?.reason
              ? compatibilityIssue.reason
              : compatibilityIssue?.requiredRange && compatibilityIssue.currentVersion
                ? t(
                  'plugins.discover.incompatibleTooltip',
                  { range: compatibilityIssue.requiredRange, current: compatibilityIssue.currentVersion },
                  'Requires platform {range} (current: v{current})',
                )
                : compatibilityIssue?.requiredRange
                  ? t(
                    'plugins.discover.incompatibleInstallHint',
                    { range: compatibilityIssue.requiredRange },
                    'Update platform to {range} to install',
                  )
                  : compatibilityLabel;
            const surfacesText = item.surfaces?.length
              ? item.surfaces.map(surfaceLabel).join(' · ')
              : item.source === 'registry' && item.publisher
                ? item.publisher
                : undefined;

            return (
              <article
                className={`${styles.card} ${showCompatibilityWarning ? styles.cardIncompatible : ''}`}
                key={`${item.source}:${item.detailPath}:${item.identity}`}
              >
                <div className={styles.cardHeader}>
                  <PackageMark kind={item.kind} name={item.name} identity={item.identity} {...(state.icon ? { icon: state.icon } : {})} />
                  <div className={styles.cardTitleStack}>
                    <div className={styles.cardTitleBlock}>
                      <Link className={styles.name} to={state.detailHref}>
                        {item.name}
                      </Link>
                      {kind === "all" && <span className={styles.kindTag}>{kindLabel}</span>}
                    </div>
                    {surfacesText && <span className={styles.cardSurfaces}>{surfacesText}</span>}
                  </div>
                </div>

                <p className={styles.description}>
                  {item.description || t("plugins.discover.noDescription", undefined, "No description provided.")}
                </p>

                <div className={styles.cardFooter}>
                  <div className={styles.cardStatus}>
                    {showCompatibilityWarning ? (
                      <UITooltip title={compatibilityTooltip}>
                        <span className={`${styles.statusWarningWrap} ${styles.cardInteractive}`}>
                          <span className={styles.statusDotWarning} aria-hidden="true" />
                          <span className={styles.statusWarningText}>{compatibilityLabel}</span>
                        </span>
                      </UITooltip>
                    ) : showTrustWarning ? (
                      <UITooltip title={trustTooltip}>
                        <span className={`${styles.statusWarningWrap} ${styles.cardInteractive}`}>
                          <span className={styles.statusWarningIcon} aria-hidden="true">
                            <UIIcon name="shield-alert" size="xs" />
                          </span>
                          <span className={styles.statusWarningText}>{trustBadgeLabel}</span>
                        </span>
                      </UITooltip>
                    ) : isOutdated && state.canManageEntry ? (
                      <span className={styles.updateBadge}>
                        {t("plugins.discover.updateAvailable", undefined, "Update available")}
                      </span>
                    ) : state.entry ? (
                      <>
                        <span
                          className={state.entry.enabled === false ? styles.statusDotDisabled : styles.statusDotInstalled}
                          aria-hidden="true"
                        />
                        <span className={styles.cardOrigin}>{statusText}</span>
                      </>
                    ) : (
                      <span className={styles.cardOrigin}>{originLabel}</span>
                    )}
                  </div>

                  <div className={styles.actions}>
                    {state.entry ? (
                      <>
                        {canUpdate && (
                          showCompatibilityWarning ? (
                            <UITooltip title={compatibilityTooltip}>
                              <span>
                                <UIButton
                                  size="small"
                                  variant="primary"
                                  aria-label={t("plugins.discover.updateAria", { name: item.name, version: targetStableVersion ?? item.version }, "Update {name} to v{version}")}
                                  disabled
                                >
                                  {t("plugins.common.update", undefined, "Update")}
                                </UIButton>
                              </span>
                            </UITooltip>
                          ) : (
                            <UIButton
                              size="small"
                              variant="primary"
                              aria-label={t("plugins.discover.updateAria", { name: item.name, version: targetStableVersion ?? item.version }, "Update {name} to v{version}")}
                              disabled={(getKindDescriptor(item.kind).targetScope === "project" && state.entry.scope === "project" && !projectId) || (item.source === "registry" && !trusted)}
                              loading={updatingId === item.identity || reviewing === item.identity}
                              onClick={() => {
                                if (item.source === "registry") {
                                  void install(item);
                                } else {
                                  void handleUpdate(item);
                                }
                              }}
                            >
                              {t("plugins.common.update", undefined, "Update")}
                            </UIButton>
                          )
                        )}
                        {state.page && !showTrustWarning ? (
                          <UIButton size="small" onClick={() => navigate(state.page!.route)}>
                            {t("plugins.common.open", undefined, "Open")}
                          </UIButton>
                        ) : !canUpdate ? (
                          <span className={styles.cardArrow} aria-hidden="true">
                            <UIIcon name="arrow-right" size="xs" />
                          </span>
                        ) : null}
                      </>
                    ) : state.inventoryLoading ? null : !state.available ? (
                      <span className={styles.meta}>
                        {t("plugins.discover.statusUnavailable", undefined, "Status unavailable")}
                      </span>
                    ) : state.permitted ? (
                      showCompatibilityWarning ? (
                        <UITooltip title={compatibilityTooltip}>
                          <span>
                            <UIButton
                              size="small"
                              aria-label={t("plugins.discover.installAria", { name: item.name }, "Install {name}")}
                              disabled
                            >
                              {t("plugins.common.install", undefined, "Install")}
                            </UIButton>
                          </span>
                        </UITooltip>
                      ) : (
                        <UIButton
                          size="small"
                          aria-label={t("plugins.discover.installAria", { name: item.name }, "Install {name}")}
                          disabled={(getKindDescriptor(item.kind).targetScope === "project" && !projectId) || (item.source === "registry" && !trusted)}
                          loading={reviewing === item.identity}
                          onClick={() => { void install(item); }}
                        >
                          {t("plugins.common.install", undefined, "Install")}
                        </UIButton>
                      )
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
      <McpCatalogConnectDrawer entry={selectedMcpEntry} onClose={() => setSelectedMcpEntry(null)} />
    </section>
  );
}
