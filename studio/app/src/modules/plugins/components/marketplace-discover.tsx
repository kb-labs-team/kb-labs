import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePlatformAdapters, useProjectPlugins } from '@kb-labs/studio-data-client';
import { UIAlert, UIButton } from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import {
  filterCatalogItems, gatewayCatalogItems, getKindDescriptor, registryCatalogItems,
  type CatalogItem, type KindFilter, type SourceFilter,
} from '../model/marketplace-catalog';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';
import { PackageMark, resolvePackageIcon } from './marketplace-package-row';
import styles from './marketplace.module.css';

function SourceError({ name, retry }: { name: string; retry: () => void }) {
  return (
    <div className={styles.sourceError} role="alert">
      <span>{name} unavailable</span><UIButton size="small" variant="text" onClick={retry}>Retry</UIButton>
    </div>
  );
}

export function MarketplaceDiscover({ query, kind, source, returnTo }: {
  query: string; kind: KindFilter; source: SourceFilter; returnTo: string;
}) {
  const sources = useDataSources();
  const auth = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { projectId } = useProjectContext();
  const { registry: studioRegistry } = useRegistryV2();
  const installedPlugins = useProjectPlugins(sources.projectPlugins, projectId);
  const installedAdapters = usePlatformAdapters(sources.marketplaceInventory);
  const [registryQuery, setRegistryQuery] = useState(query.trim());
  useEffect(() => {
    const timer = setTimeout(() => setRegistryQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const gateway = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => sources.plugins.getPlugins(), enabled: source !== 'registry', retry: false, staleTime: 30_000,
  });
  const registry = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', registryQuery],
    queryFn: () => sources.marketplaceRegistry.listPackages(registryQuery),
    placeholderData: keepPreviousData,
    enabled: source !== 'gateway', retry: false, staleTime: 30_000,
  });
  const status = useQuery({
    queryKey: ['marketplace', 'registry', 'status'],
    queryFn: () => sources.marketplaceRegistry.getStatus(),
    enabled: source !== 'gateway', retry: false, staleTime: 30_000,
  });
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const items = filterCatalogItems([
    ...(source !== 'registry' ? gatewayCatalogItems(gateway.data?.manifests ?? []) : []),
    ...(source !== 'gateway' ? registryCatalogItems(registry.data ?? []) : []),
  ], query, kind, source);
  const loading = (source !== 'registry' && gateway.isLoading) || (source !== 'gateway' && registry.isLoading);
  const trusted = status.data?.trustedInstallAvailable === true;

  function itemState(item: CatalogItem) {
    const descriptor = getKindDescriptor(item.kind);
    const inventory = descriptor.targetScope === 'project' ? installedPlugins : installedAdapters;
    const entry = inventory.data?.find(entry => entry.id === item.identity);
    const registered = item.kind === 'plugin' ? studioRegistry.plugins.find(plugin => plugin.pluginId === item.identity) : undefined;
    const page = entry?.enabled ? registered?.pages.find(page => !page.route.includes(':')) : undefined;
    const icon = resolvePackageIcon(item.icon, registered?.menus[0]?.icon, registered?.pages[0]?.icon);
    const permitted = auth.status === 'authenticated' && auth.permissions.has(descriptor.writePermission);
    return { entry, page, icon, permitted, available: inventory.isSuccess };
  }

  async function install(item: CatalogItem) {
    if (reviewing) return;
    setReviewError(null);
    if (item.source === 'registry') {
      const summary = registry.data?.find(entry => entry.identity === item.identity);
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
        });
      } catch {
        setReviewError('Could not load package details for installation review.');
      } finally {
        setReviewing(null);
      }
      return;
    }
    setRequest({
      kind: item.kind, identity: item.identity, name: item.name, version: item.version, source: item.source,
      ...(item.permissions ? { permissions: item.permissions } : {}),
    });
  }

  return (
    <section className={styles.section} aria-label="Discover packages">
      {source !== 'registry' && gateway.isError && <SourceError name="Gateway" retry={() => { void gateway.refetch(); }} />}
      {source !== 'gateway' && registry.isError && <SourceError name="Registry" retry={() => { void registry.refetch(); }} />}
      {source !== 'gateway' && registry.isSuccess && !status.isLoading && !trusted && (
        <p className={styles.notice}>Registry installation requires a trusted Registry URL and signing key on this host.</p>
      )}
      {reviewError && <UIAlert variant="error" message={reviewError} showIcon />}
      {loading && <p role="status">Loading packages…</p>}
      {!loading && items.length === 0 && (
        <div className={styles.empty}>
          {query ? 'No packages match your search.' : source === 'gateway' ? 'No Gateway packages found'
            : source === 'registry' ? 'No Registry packages found'
            : gateway.isSuccess && !registry.isSuccess ? 'No Gateway packages found' : 'No packages found'}
        </div>
      )}
      {items.length > 0 && <div className={styles.grid}>{items.map(item => {
        const state = itemState(item);
        return <article className={styles.card} key={`${item.source}:${item.identity}`}>
          <div className={styles.cardHeader}>
            <PackageMark kind={item.kind} name={item.name} {...(state.icon ? { icon: state.icon } : {})} />
            <div className={styles.rowIdentity}>
              <Link className={styles.name} to={`${item.detailPath}?returnTo=${encodeURIComponent(returnTo)}`}>{item.name}</Link>
              <code>{item.identity}</code>
            </div>
          </div>
          <p className={styles.description}>{item.description || 'No description provided.'}</p>
          <div className={styles.cardFooter}>
            <div className={styles.meta}>
              <span>{getKindDescriptor(item.kind).label}</span>
              <span>v{item.version}</span><span>{item.source === 'gateway' ? 'Gateway' : 'Registry'}</span>
            </div>
            {state.entry ? (
              <div className={styles.actions}>
                {state.page ? <UIButton size="small" onClick={() => navigate(state.page!.route)}>Open</UIButton> : <span>Installed</span>}
              </div>
            ) : !state.available ? <span className={styles.meta}>Installation status unavailable</span>
              : <UIButton size="small" aria-label={`Install ${item.name}`}
                  disabled={!state.permitted || (getKindDescriptor(item.kind).targetScope === 'project' && !projectId) || (item.source === 'registry' && !trusted)}
                  loading={reviewing === item.identity} onClick={() => { void install(item); }}>Install</UIButton>}
          </div>
        </article>;
      })}</div>}
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
    </section>
  );
}
