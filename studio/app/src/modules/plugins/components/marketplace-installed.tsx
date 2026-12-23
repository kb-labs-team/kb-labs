import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  usePlatformAdapters, usePlatformPlugins, useProjectPlugins, useSetProjectPluginEnabled,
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
import { gatewayCatalogItems, getInventoryKind, packageDisplayName, type KindFilter } from '../model/marketplace-catalog';
import { PackageRow, resolvePackageIcon } from './marketplace-package-row';
import { runMarketplaceOperation } from './marketplace-operation';
import { MarketplaceRemovalDialog } from './marketplace-removal-dialog';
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
  const canWrite = auth.status === 'authenticated' && auth.permissions.has('plugins:write');
  const { projectPlugins, marketplaceInventory, plugins } = useDataSources();
  const projectInventory = useProjectPlugins(projectPlugins, projectId);
  const platformInventory = usePlatformPlugins(marketplaceInventory);
  const metadata = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => plugins.getPlugins(),
    staleTime: 30_000, retry: false,
  });
  const enable = useSetProjectPluginEnabled(projectPlugins, projectId);
  const { registry } = useRegistryV2();
  const pendingRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const catalog = new Map(gatewayCatalogItems(metadata.data?.manifests ?? []).map(item => [item.identity, item]));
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

  async function toggle(id: string, enabled: boolean) {
    if (pendingRef.current.has(id)) return;
    pendingRef.current.add(id);
    setPendingIds(new Set(pendingRef.current));
    try {
      await runMarketplaceOperation(`enable:${projectId}:${id}:${enabled}`,
        () => enable.mutateAsync({ packageId: id, enabled }), () => {
          void projectInventory.refetch();
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        });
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
            const icon = resolvePackageIcon(catalog.get(item.id)?.icon, registered?.menus[0]?.icon, registered?.pages[0]?.icon);
            return <PackageRow key={item.id} kind="plugin" name={name} identity={item.id} version={item.version || catalog.get(item.id)?.version || undefined}
              {...(item.integrity ? { integrity: item.integrity } : {})}
              {...(icon ? { icon } : {})}
              {...(description ? { description } : {})}
              scope={item.scope === 'platform' ? 'Platform' : 'Project'} source={item.source} enabled={item.enabled} pending={pendingIds.has(item.id)}
              detailPath={`/marketplace/installed/plugin/${encodeURIComponent(item.id)}?returnTo=${encodeURIComponent(returnTo)}`}
              {...(openPath ? { openPath } : {})}
              {...(item.scope === 'project' && canWrite ? {
                onToggle: (checked: boolean) => { void toggle(item.id, checked); },
                onRemove: () => setRemoving({ id: item.id, name }),
              } : {})} />;
          })}</div>}
      {removing && <MarketplaceRemovalDialog request={{ identity: removing.id, name: removing.name }}
        onClose={() => setRemoving(null)} />}
    </section>
  );
}

function InstalledAdapters({ query, returnTo }: { query: string; returnTo: string }) {
  const { t } = useLocale();
  const { marketplaceInventory } = useDataSources();
  const inventory = usePlatformAdapters(marketplaceInventory);
  const entries = (inventory.data ?? []).filter(item => getInventoryKind(item.primaryKind, 'adapter') === 'adapter' && matches(query, item.id, packageDisplayName(item.id, 'adapter')));
  return (
    <section className={styles.section}>
      <h2>{t('plugins.installed.adaptersTitle', undefined, 'Adapters')}</h2>
      {inventory.isLoading ? <p role="status">{t('plugins.installed.adaptersLoading', undefined, 'Loading adapters…')}</p>
        : inventory.isError ? <EmptyState kind="unavailable" title={t('plugins.installed.adaptersUnavailable', undefined, 'Adapters unavailable')} description={t('plugins.installed.adaptersUnavailableDesc', undefined, 'Installed adapters could not be loaded.')}
            action={{ label: t('plugins.common.retry', undefined, 'Retry'), onClick: () => { void inventory.refetch(); } }} />
        : entries.length === 0 ? <p>{query ? t('plugins.installed.adaptersEmptySearch', undefined, 'No adapters match your search.') : t('plugins.installed.adaptersEmpty', undefined, 'No adapters installed')}</p>
        : <div className={styles.rows}>{entries.map(item => <PackageRow key={item.id} kind="adapter" name={packageDisplayName(item.id, 'adapter')}
            identity={item.id} version={item.version} source={item.source}
            detailPath={`/marketplace/installed/adapter/${encodeURIComponent(item.id)}?returnTo=${encodeURIComponent(returnTo)}`} />)}</div>}
    </section>
  );
}

export function MarketplaceInstalled({ query, kind, returnTo }: { query: string; kind: KindFilter; returnTo: string }) {
  return <>{kind !== 'adapter' && <InstalledPlugins query={query} returnTo={returnTo} />}
    {kind !== 'plugin' && <InstalledAdapters query={query} returnTo={returnTo} />}</>;
}
