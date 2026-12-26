import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  usePlatformAdapters, usePlatformMcpServers, usePlatformPlugins, useProjectPlugins,
  useSetPlatformPackageEnabled, useSetProjectPluginEnabled,
  type MarketplaceInstalledPackage,
} from '@kb-labs/studio-data-client';
import { UIMessage } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { EmptyState } from '@/components/empty-state';
import { canManageInstalledPackage } from '../model/marketplace-access';
import {
  formatAdapterSlotLabel,
  gatewayCatalogItems,
  getAdapterDisplayName,
  getInventoryKind,
  packageDisplayName,
  type KindFilter,
} from '../model/marketplace-catalog';
import { PackageRow, PackageMark, resolvePackageIcon } from './marketplace-package-row';
import {
  canOpenPluginSettings,
  resolveEffectivePluginSettingsMeta,
  resolvePluginSettingsTarget,
} from '../utils/plugin-settings-navigation';
import { runMarketplaceOperation } from './marketplace-operation';
import { MarketplaceRemovalDialog, type MarketplaceRemovalRequest } from './marketplace-removal-dialog';
import styles from './marketplace.module.css';

function matches(query: string, ...values: string[]) {
  return values.some(value => value.toLowerCase().includes(query.trim().toLowerCase()));
}

function InstalledPlugins({ query, returnTo }: { query: string; returnTo: string }) {
  const { locale, t } = useLocale();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const auth = useAuth();
  const queryClient = useQueryClient();
  const canWriteProject = canManageInstalledPackage(auth, 'plugin', 'project');
  const canWritePlatform = canManageInstalledPackage(auth, 'plugin', 'platform');
  const { projectPlugins, marketplaceInventory, plugins } = useDataSources();
  const projectInventory = useProjectPlugins(projectPlugins, projectId);
  const platformInventory = usePlatformPlugins(marketplaceInventory);
  const metadata = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => plugins.getPlugins(),
    staleTime: 30_000, retry: false,
  });
  const enableProject = useSetProjectPluginEnabled(projectPlugins, projectId);
  const enablePlatform = useSetPlatformPackageEnabled(marketplaceInventory);
  const { registry } = useRegistryV2();
  const pendingRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [removing, setRemoving] = useState<MarketplaceRemovalRequest | null>(null);
  const catalog = new Map(gatewayCatalogItems(metadata.data?.manifests ?? []).map(item => [item.identity, item]));
  const manifestById = new Map((metadata.data?.manifests ?? []).map(entry => [entry.pluginId, entry.manifest]));
  const merged = new Map<string, MarketplaceInstalledPackage>();
  for (const item of platformInventory.data ?? []) {
    merged.set(item.id, item);
  }
  for (const item of projectInventory.data ?? []) {
    merged.set(item.id, item);
  }
  const getPluginName = (id: string) => (
    (locale !== 'en' ? manifestI18n[id]?.manifest?.display?.name : undefined)
    ?? catalog.get(id)?.name
    ?? packageDisplayName(id, 'plugin')
  );
  const getPluginDescription = (id: string) => (
    (locale !== 'en' ? manifestI18n[id]?.manifest?.display?.description : undefined)
    ?? catalog.get(id)?.description
  );
  const allEntries = Array.from(merged.values()).filter(item => getInventoryKind(item.primaryKind, 'plugin') === 'plugin');
  const entries = allEntries.filter(item => matches(query, item.id, getPluginName(item.id), catalog.get(item.id)?.name ?? ''));
  const isLoading = (Boolean(projectId) && projectInventory.isLoading) || platformInventory.isLoading;
  const isError = (Boolean(projectId) && projectInventory.isError) || platformInventory.isError;
  const retry = () => {
    if (projectId && projectInventory.isError) { void projectInventory.refetch(); }
    if (platformInventory.isError) { void platformInventory.refetch(); }
  };

  async function toggle(item: MarketplaceInstalledPackage, enabled: boolean) {
    const id = item.id;
    if (pendingRef.current.has(id)) return;
    pendingRef.current.add(id);
    setPendingIds(new Set(pendingRef.current));
    const isPlatform = item.scope === 'platform';
    try {
      await runMarketplaceOperation(
        `enable:${isPlatform ? 'platform' : projectId}:${id}:${enabled}`,
        () => isPlatform
          ? enablePlatform.mutateAsync({ packageId: id, enabled })
          : enableProject.mutateAsync({ packageId: id, enabled }),
        () => {
          if (isPlatform) { void platformInventory.refetch(); }
          else { void projectInventory.refetch(); }
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      UIMessage.success(
        enabled
          ? t('plugins.installed.enabledToast', { id }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id }, 'Disabled {id}'),
      );
    } catch (error) {
      UIMessage.error(error instanceof Error ? error.message : t('plugins.installed.updateErrorShort', undefined, 'Could not update the plugin.'));
    } finally {
      pendingRef.current.delete(id);
      setPendingIds(new Set(pendingRef.current));
    }
  }

  return (
    <section className={styles.section}>
      <h2>{t('plugins.installed.pluginsTitle', undefined, 'Plugins')}</h2>
      {allEntries.length === 0 && isLoading ? <p role="status">{t('plugins.installed.pluginsLoading', undefined, 'Loading plugins…')}</p>
        : allEntries.length === 0 && isError ? <EmptyState kind="unavailable" title={t('plugins.installed.pluginsUnavailable', undefined, 'Plugins unavailable')} description={t('plugins.installed.pluginsUnavailableDesc', undefined, 'Installed plugins could not be loaded.')}
            action={{ label: t('plugins.common.retry', undefined, 'Retry'), onClick: retry }} />
        : !projectId && allEntries.length === 0 ? <p>{t('plugins.installed.pluginsSelectProject', undefined, 'Select a project to view installed plugins.')}</p>
        : entries.length === 0 ? <p>{query ? t('plugins.installed.pluginsEmptySearch', undefined, 'No plugins match your search.') : t('plugins.installed.pluginsEmpty', undefined, 'No plugins installed')}</p>
        : <div className={styles.rows}>{entries.map(item => {
            const name = getPluginName(item.id);
            const description = getPluginDescription(item.id);
            const registered = registry.plugins.find(plugin => plugin.pluginId === item.id);
            const openPath = item.enabled ? registered?.pages.find(page => !page.route.includes(':'))?.route : undefined;
            const manifest = manifestById.get(item.id);
            const manifestSettings = manifest
              ? {
                  ...(manifest.studio?.settings?.pageId ? { customPageId: manifest.studio.settings.pageId } : {}),
                  ...(manifest.studio?.settings?.query ? { customQuery: manifest.studio.settings.query } : {}),
                  hasSchema: Boolean(manifest.configSection && manifest.settings?.schema),
                  hasUserOverridable: Boolean(manifest.settings?.userOverridable?.length),
                }
              : undefined;
            const effectiveSettingsMeta = resolveEffectivePluginSettingsMeta({
              pluginId: item.id,
              settingsMeta: item.settingsMeta,
              registryPlugins: registry.plugins,
              manifestSettings,
              permissions: auth.status === 'authenticated' ? auth.permissions : undefined,
              authEnabled: auth.status === 'authenticated' && Boolean(auth.enforcePluginAccess),
            });
            const settingsPath = item.enabled && canOpenPluginSettings(effectiveSettingsMeta)
              ? resolvePluginSettingsTarget(item.id, effectiveSettingsMeta, registry.plugins)
              : undefined;
            const icon = resolvePackageIcon(catalog.get(item.id)?.icon, registered?.menus[0]?.icon, registered?.pages[0]?.icon);
            const canMutate = item.scope === 'platform'
              ? canWritePlatform && Boolean(marketplaceInventory.enablePlatformPackage && marketplaceInventory.disablePlatformPackage)
              : canWriteProject;
            const canRemove = item.scope === 'platform'
              ? canWritePlatform && Boolean(marketplaceInventory.uninstallPlatformPackage)
              : canWriteProject;
            return <PackageRow key={item.id} kind="plugin" name={name} identity={item.id} version={item.version || catalog.get(item.id)?.version || undefined}
              {...(icon ? { icon } : {})}
              {...(description ? { description } : {})}
              scope={item.scope === 'platform' ? 'Platform' : 'Project'} source={item.source} enabled={item.enabled} pending={pendingIds.has(item.id)}
              detailPath={`/marketplace/installed/plugin/${encodeURIComponent(item.id)}?returnTo=${encodeURIComponent(returnTo)}`}
              {...(settingsPath ? { settingsPath } : {})}
              {...(openPath ? { openPath } : {})}
              {...(canMutate ? { onToggle: (checked: boolean) => { void toggle(item, checked); } } : {})}
              {...(canRemove ? { onRemove: () => setRemoving({ identity: item.id, name, kind: 'plugin', scope: item.scope }) } : {})} />;
          })}</div>}
      {removing && <MarketplaceRemovalDialog request={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}

function InstalledAdapters({ query, returnTo }: { query: string; returnTo: string }) {
  const { t } = useLocale();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const { marketplaceInventory } = useDataSources();
  const inventory = usePlatformAdapters(marketplaceInventory);
  const enablePlatform = useSetPlatformPackageEnabled(marketplaceInventory);
  const canWriteAdapter = canManageInstalledPackage(auth, 'adapter', 'platform');
  const pendingRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [removing, setRemoving] = useState<MarketplaceRemovalRequest | null>(null);

  const entries = (inventory.data ?? []).filter(item =>
    getInventoryKind(item.primaryKind, 'adapter') === 'adapter'
    && matches(query, item.id, getAdapterDisplayName(item), item.description ?? '', ...(item.adapterMeta?.activeSlots ?? [])),
  );

  async function toggle(item: MarketplaceInstalledPackage, enabled: boolean) {
    const id = item.id;
    if (pendingRef.current.has(id)) return;
    pendingRef.current.add(id);
    setPendingIds(new Set(pendingRef.current));
    try {
      await runMarketplaceOperation(
        `enable:platform:${id}:${enabled}`,
        () => enablePlatform.mutateAsync({ packageId: id, enabled }),
        () => {
          void inventory.refetch();
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      UIMessage.success(
        enabled
          ? t('plugins.installed.enabledToast', { id: getAdapterDisplayName(item) }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: getAdapterDisplayName(item) }, 'Disabled {id}'),
      );
    } catch (error) {
      UIMessage.error(error instanceof Error ? error.message : t('plugins.installed.updateErrorAdapter', undefined, 'Could not update the adapter.'));
    } finally {
      pendingRef.current.delete(id);
      setPendingIds(new Set(pendingRef.current));
    }
  }

  return (
    <section className={styles.section}>
      <h2>{t('plugins.installed.adaptersTitle', undefined, 'Adapters')}</h2>
      {inventory.isLoading ? <p role="status">{t('plugins.installed.adaptersLoading', undefined, 'Loading adapters…')}</p>
        : inventory.isError ? <EmptyState kind="unavailable" title={t('plugins.installed.adaptersUnavailable', undefined, 'Adapters unavailable')} description={t('plugins.installed.adaptersUnavailableDesc', undefined, 'Installed adapters could not be loaded.')}
            action={{ label: t('plugins.common.retry', undefined, 'Retry'), onClick: () => { void inventory.refetch(); } }} />
        : entries.length === 0 ? <p>{query ? t('plugins.installed.adaptersEmptySearch', undefined, 'No adapters match your search.') : t('plugins.installed.adaptersEmpty', undefined, 'No adapters installed')}</p>
        : <div className={styles.rows}>{entries.map(item => {
            const name = getAdapterDisplayName(item);
            const activeSlots = item.adapterMeta?.activeSlots ?? [];
            const canToggle = canWriteAdapter && Boolean(marketplaceInventory.enablePlatformPackage && marketplaceInventory.disablePlatformPackage);
            const canRemove = canWriteAdapter && Boolean(marketplaceInventory.uninstallPlatformPackage);
            const badges = (
              <span className={styles.slotBadges}>
                {activeSlots.length > 0
                  ? activeSlots.map(slot => (
                    <span key={slot} className={styles.slotBadge}>{formatAdapterSlotLabel(slot)}</span>
                  ))
                  : (
                    <span className={styles.slotBadgeUnbound}>{t('plugins.installed.unboundSlot', undefined, 'Unbound')}</span>
                  )}
              </span>
            );
            return <PackageRow key={item.id} kind="adapter" name={name}
              identity={item.id} version={item.version} source={item.source}
              {...(item.description ? { description: item.description } : {})}
              badges={badges}
              enabled={item.enabled} pending={pendingIds.has(item.id)}
              detailPath={`/marketplace/installed/adapter/${encodeURIComponent(item.id)}?returnTo=${encodeURIComponent(returnTo)}`}
              {...(canToggle ? { onToggle: (checked: boolean) => { void toggle(item, checked); } } : {})}
              {...(canRemove ? { onRemove: () => setRemoving({ identity: item.id, name, kind: 'adapter', scope: 'platform', activeSlots }) } : {})} />;
          })}</div>}
      {removing && <MarketplaceRemovalDialog request={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}

function InstalledMcpServers({ query }: { query: string }) {
  const { t } = useLocale();
  const { projectId } = useProjectContext();
  const sources = useDataSources();
  const mcpScope = projectId ? 'project' : 'platform';
  const mcpQuery = usePlatformMcpServers(sources.platform, mcpScope, projectId);
  const servers = (mcpQuery.data?.effectiveServers ?? mcpQuery.data?.servers ?? []).filter((server) =>
    matches(query, server.id, server.name, server.description ?? '', server.transport),
  );
  if (mcpQuery.isLoading || mcpQuery.isError) {
    return null;
  }
  return (
    <section className={styles.section}>
      <h2>{t('plugins.installed.mcpTitle', undefined, 'MCP servers')}</h2>
      {servers.length === 0 ? (
        <p>{t('plugins.installed.mcpEmpty', undefined, 'No MCP servers connected yet.')}</p>
      ) : (
        <div className={styles.rows}>
          {servers.map((server) => (
            <article key={server.id} className={styles.row}>
              <PackageMark kind="mcp-server" name={server.name} icon="plug" />
              <div className={styles.rowIdentity}>
                <span className={styles.name}>{server.name}</span>
                <code>{server.id}</code>
              </div>
              <div className={styles.rowMeta}>
                <span>{server.transport.toUpperCase()}</span>
                {server.auth?.type === 'oauth' && <span className={styles.rowSource}>OAuth 2.1</span>}
              </div>
              <div className={styles.rowActions}>
                <Link className={styles.directInstall} to="/admin/platform/mcp">
                  {t('plugins.common.manage', undefined, 'Manage')}
                </Link>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function MarketplaceInstalled({ query, kind, returnTo }: { query: string; kind: KindFilter; returnTo: string }) {
  return <>{(kind === 'all' || kind === 'plugin') && <InstalledPlugins query={query} returnTo={returnTo} />}
    {(kind === 'all' || kind === 'adapter') && <InstalledAdapters query={query} returnTo={returnTo} />}
    {(kind === 'all' || kind === 'mcp-server') && <InstalledMcpServers query={query} />}</>;
}
