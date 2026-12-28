import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  KBError,
  useMcpCatalog,
  usePlatformAdapters,
  usePlatformMcpServers,
  usePlatformPlugins,
  useProjectPlugins,
  useUpdateProjectPlugin,
  type MarketplaceInstalledPackage,
  type PlatformMcpCatalogEntry,
} from '@kb-labs/studio-data-client';
import { UIAlert, UIButton, UIMessage, UISkeleton, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getCsrfHeaders } from '@/auth/http-client';
import { canManageInstalledPackage, canManagePackage, canWritePlatformMcp, canWriteProjectMcp } from '../model/marketplace-access';
import {
  filterCatalogItems,
  gatewayCatalogItems,
  getKindDescriptor,
  isUpdateAvailable,
  mcpDetailPath,
  packageDetailPath,
  registryCatalogItems,
  resolveRegistrySummaryIdentity,
  type CatalogItem,
  type KindFilter,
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

export function MarketplaceDiscover({ query, kind, source, returnTo }: {
  query: string; kind: KindFilter; source: SourceFilter; returnTo: string;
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

  const mergedPlugins = new Map<string, MarketplaceInstalledPackage>();
  for (const item of installedPlatformPlugins.data ?? []) {
    mergedPlugins.set(item.id, item);
  }
  for (const item of installedPlugins.data ?? []) {
    mergedPlugins.set(item.id, item);
  }

  const activeRegistryError = registryNotConfigured
    ? null
    : (registryBlockedError ?? (registry.isError ? registry.error : null));
  const rawItems = kind === 'mcp-server' ? [] : [
    ...(source !== 'registry' ? gatewayCatalogItems(gateway.data?.manifests ?? []) : []),
    ...(source !== 'gateway' && !registryBlockedError && !registryNotConfigured ? registryCatalogItems(registry.data ?? []) : []),
  ].map(localizeItem);

  const items = filterCatalogItems(rawItems, query, kind, source);
  const loading = (kind !== 'mcp-server' && (
    (source !== 'registry' && gateway.isLoading)
    || (source !== 'gateway' && !registryBlockedError && (status.isLoading || (!registryNotConfigured && registry.isLoading)))
  )) || (showMcpCatalog && mcpCatalog.isLoading);
  const trusted = status.data?.trustedInstallAvailable === true;

  function itemState(item: CatalogItem) {
    const entry = item.kind === 'plugin'
      ? mergedPlugins.get(item.identity)
      : installedAdapters.data?.find(candidate => candidate.id === item.identity);
    const registered = item.kind === 'plugin' ? studioRegistry.plugins.find(plugin => plugin.pluginId === item.identity) : undefined;
    const page = entry?.enabled ? registered?.pages.find(p => !p.route.includes(':')) : undefined;
    const icon = resolvePackageIcon(item.icon, registered?.menus[0]?.icon, registered?.pages[0]?.icon);
    const permitted = canManagePackage(auth, item.kind);
    const canManageEntry = entry
      ? canManageInstalledPackage(auth, item.kind, entry.scope === 'platform' || item.kind === 'adapter' ? 'platform' : 'project')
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
    return { entry, page, icon, permitted, canManageEntry, inventoryLoading, available, detailHref };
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
        setRequest({
          kind: item.kind, identity: pkg.meta.identity, name: item.name, version: pkg.meta.version,
          source: 'registry', trusted,
          ...(pkg.meta.permissions ? { permissions: pkg.meta.permissions } : {}),
          ...(previousPermissions !== undefined ? { previousPermissions } : {}),
        });
      } catch {
        setReviewError(t('plugins.discover.reviewLoadError', undefined, 'Could not load package details for installation review.'));
      } finally {
        setReviewing(null);
      }
      return;
    }
    setRequest({
      kind: item.kind, identity: item.identity, name: item.name, version: item.version, source: item.source,
      ...(item.permissions ? { permissions: item.permissions } : {}),
      ...(previousPermissions !== undefined ? { previousPermissions } : {}),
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
      {loading && (
        <div className={styles.grid} role="status" aria-label={t('plugins.discover.loading', undefined, 'Loading packages…')}>
          {[0, 1, 2].map(idx => (
            <div className={styles.card} key={idx}>
              <UISkeleton active lines={3} />
            </div>
          ))}
        </div>
      )}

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
      {mcpEntries.length > 0 && (
        <div className={`${styles.grid} ${items.length > 0 ? styles.mcpGridSpacing : ""}`} aria-label={t("plugins.mcpCatalog.regionAria", undefined, "MCP servers catalog")}>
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
                  <div className={styles.cardTitleBlock}>
                    <Link className={styles.name} to={detailHref}>
                      {entry.name}
                    </Link>
                    {kind === "all" && <span className={styles.kindTag}>{t("plugins.kind.mcpServer", undefined, "MCP server")}</span>}
                  </div>
                </div>
                <p className={styles.description}>{localizedDesc}</p>
                <div className={styles.cardFooter}>
                  <UITooltip title={entry.url}>
                    <span className={styles.cardOrigin}>{footerOrigin}</span>
                  </UITooltip>
                  <div className={styles.actions}>
                    {connected ? (
                      <UIButton size="small" onClick={() => navigate(detailHref)}>
                        {t("plugins.common.manage", undefined, "Manage")}
                      </UIButton>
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

      {items.length > 0 && (
        <div className={styles.grid}>
          {items.map(item => {
            const state = itemState(item);
            const kindLabel = item.kind === "plugin"
              ? t("plugins.kind.plugin", undefined, "Plugin")
              : t("plugins.kind.adapter", undefined, "Adapter");
            const isOutdated = Boolean(
              state.entry
              && item.kind === "plugin"
              && isUpdateAvailable(state.entry.version, item.version),
            );
            const canUpdate = isOutdated && state.canManageEntry;
            const originLabel = item.source === "gateway"
              ? t("plugins.source.localInstallation", undefined, "Available on this installation")
              : item.publisher || t("plugins.source.registry", undefined, "Registry");
            const statusText = state.entry
              ? state.entry.enabled === false
                ? t("plugins.common.disabled", undefined, "Disabled")
                : state.entry.scope === "platform" && !state.canManageEntry
                  ? t("plugins.installed.platformManaged", undefined, "Platform-managed")
                  : state.entry.scope === "platform"
                    ? t("plugins.discover.installedPlatform", undefined, "Installed · Platform")
                    : t("plugins.discover.installedProject", undefined, "Installed · Project")
              : originLabel;

            return (
              <article className={styles.card} key={`${item.source}:${item.detailPath}:${item.identity}`}>
                <div className={styles.cardHeader}>
                  <PackageMark kind={item.kind} name={item.name} identity={item.identity} {...(state.icon ? { icon: state.icon } : {})} />
                  <div className={styles.cardTitleBlock}>
                    <UITooltip title={item.identity}>
                      <Link className={styles.name} to={state.detailHref}>
                        {item.name}
                      </Link>
                    </UITooltip>
                    {kind === "all" && <span className={styles.kindTag}>{kindLabel}</span>}
                  </div>
                </div>

                <p className={styles.description}>
                  {item.description || t("plugins.discover.noDescription", undefined, "No description provided.")}
                </p>

                <div className={styles.cardFooter}>
                  <UITooltip title={item.source === "gateway" ? item.identity : `${item.identity} · v${item.version}`}>
                    <span className={styles.cardOrigin}>
                    {canUpdate ? (
                      <span className={styles.updateBadge}>
                        {t("plugins.discover.updateAvailable", undefined, "Update available")}
                      </span>
                    ) : (
                      statusText
                    )}
                    </span>
                  </UITooltip>

                  <div className={styles.actions}>
                    {state.entry ? (
                      <>
                        {canUpdate && (
                          <UIButton
                            size="small"
                            variant="primary"
                            aria-label={t("plugins.discover.updateAria", { name: item.name, version: item.version }, "Update {name} to v{version}")}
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
                        )}
                        {state.page ? (
                          <UIButton size="small" onClick={() => navigate(state.page!.route)}>
                            {t("plugins.common.open", undefined, "Open")}
                          </UIButton>
                        ) : !canUpdate ? (
                          <UIButton size="small" onClick={() => navigate(state.detailHref)}>
                            {t("plugins.common.manage", undefined, "Manage")}
                          </UIButton>
                        ) : null}
                      </>
                    ) : state.inventoryLoading ? null : !state.available ? (
                      <span className={styles.meta}>
                        {t("plugins.discover.statusUnavailable", undefined, "Status unavailable")}
                      </span>
                    ) : state.permitted ? (
                      <UIButton
                        size="small"
                        aria-label={t("plugins.discover.installAria", { name: item.name }, "Install {name}")}
                        disabled={(getKindDescriptor(item.kind).targetScope === "project" && !projectId) || (item.source === "registry" && !trusted)}
                        loading={reviewing === item.identity}
                        onClick={() => { void install(item); }}
                      >
                        {t("plugins.common.install", undefined, "Install")}
                      </UIButton>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
      <McpCatalogConnectDrawer entry={selectedMcpEntry} onClose={() => setSelectedMcpEntry(null)} />
    </section>
  );
}
