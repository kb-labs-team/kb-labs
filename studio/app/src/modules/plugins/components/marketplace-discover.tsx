import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { usePlatformAdapters, useProjectPlugins, useUpdateProjectPlugin } from '@kb-labs/studio-data-client';
import { UIAlert, UIButton, UIMessage } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import {
  filterCatalogItems, gatewayCatalogItems, getKindDescriptor, isUpdateAvailable, registryCatalogItems,
  type CatalogItem, type KindFilter, type SourceFilter,
} from '../model/marketplace-catalog';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';
import { PackageMark, resolvePackageIcon } from './marketplace-package-row';
import styles from './marketplace.module.css';

function SourceError({ name, retry }: { name: string; retry: () => void }) {
  const { t } = useLocale();
  return (
    <div className={styles.sourceError} role="alert">
      <span>{t('plugins.discover.sourceUnavailable', { name }, '{name} unavailable')}</span>
      <UIButton size="small" variant="text" onClick={retry}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>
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
  const installedAdapters = usePlatformAdapters(sources.marketplaceInventory);
  const updatePlugin = useUpdateProjectPlugin(sources.projectPlugins, projectId);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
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
  const rawItems = [
    ...(source !== 'registry' ? gatewayCatalogItems(gateway.data?.manifests ?? []) : []),
    ...(source !== 'gateway' ? registryCatalogItems(registry.data ?? []) : []),
  ].map(localizeItem);
  const items = filterCatalogItems(rawItems, query, kind, source);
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

  async function handleUpdate(item: CatalogItem) {
    if (updatingId || !projectId || item.kind !== 'plugin') return;
    setUpdatingId(item.identity);
    try {
      await updatePlugin.mutateAsync(item.identity);
      UIMessage.success(t('plugins.discover.updatedToast', { name: item.name, version: item.version }, 'Updated {name} to v{version}'));
    } catch {
      UIMessage.error(t('plugins.discover.updateError', { name: item.name }, 'Could not update {name}. Try again.'));
    } finally {
      setUpdatingId(null);
    }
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
        setReviewError(t('plugins.discover.reviewLoadError', undefined, 'Could not load package details for installation review.'));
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
    <section className={styles.section} aria-label={t('plugins.discover.regionAria', undefined, 'Discover packages')}>
      {source !== 'registry' && gateway.isError && <SourceError name={t('plugins.source.gateway', undefined, 'Gateway')} retry={() => { void gateway.refetch(); }} />}
      {source !== 'gateway' && registry.isError && <SourceError name={t('plugins.source.registry', undefined, 'Registry')} retry={() => { void registry.refetch(); }} />}
      {source !== 'gateway' && registry.isSuccess && !status.isLoading && !trusted && (
        <p className={styles.notice}>{t('plugins.discover.registryTrustNotice', undefined, 'Registry installation requires a trusted Registry URL and signing key on this host.')}</p>
      )}
      {reviewError && <UIAlert variant="error" message={reviewError} showIcon />}
      {loading && <p role="status">{t('plugins.discover.loading', undefined, 'Loading packages…')}</p>}
      {!loading && items.length === 0 && (
        <div className={styles.empty}>
          {query
            ? t('plugins.discover.emptySearch', undefined, 'No packages match your search.')
            : source === 'gateway'
              ? t('plugins.discover.emptyGateway', undefined, 'No Gateway packages found')
              : source === 'registry'
                ? t('plugins.discover.emptyRegistry', undefined, 'No Registry packages found')
                : gateway.isSuccess && !registry.isSuccess
                  ? t('plugins.discover.emptyGateway', undefined, 'No Gateway packages found')
                  : t('plugins.discover.emptyDefault', undefined, 'No packages found')}
        </div>
      )}
      {items.length > 0 && <div className={styles.grid}>{items.map(item => {
        const state = itemState(item);
        const kindLabel = item.kind === 'plugin'
          ? t('plugins.kind.plugin', undefined, 'Plugin')
          : t('plugins.kind.adapter', undefined, 'Adapter');
        const sourceLabel = item.source === 'gateway'
          ? t('plugins.source.gateway', undefined, 'Gateway')
          : t('plugins.source.registry', undefined, 'Registry');
        return <article className={styles.card} key={`${item.source}:${item.identity}`}>
          <div className={styles.cardHeader}>
            <PackageMark kind={item.kind} name={item.name} {...(state.icon ? { icon: state.icon } : {})} />
            <div className={styles.rowIdentity}>
              <Link className={styles.name} to={`${item.detailPath}?returnTo=${encodeURIComponent(returnTo)}`}>{item.name}</Link>
              <code>{item.identity}</code>
            </div>
          </div>
          <p className={styles.description}>{item.description || t('plugins.discover.noDescription', undefined, 'No description provided.')}</p>
          <div className={styles.cardFooter}>
            <div className={styles.meta}>
              <span>{kindLabel}</span>
              <span>v{item.version}</span><span>{sourceLabel}</span>
              {state.entry && item.kind === 'plugin' && isUpdateAvailable(state.entry.version, item.version) && (
                <span className={styles.updateBadge}>{t('plugins.discover.updateAvailable', undefined, 'Update available')}</span>
              )}
            </div>
            {state.entry ? (
              <div className={styles.actions}>
                {item.kind === 'plugin' && isUpdateAvailable(state.entry.version, item.version) && (
                  <UIButton
                    size="small"
                    variant="primary"
                    aria-label={t('plugins.discover.updateAria', { name: item.name, version: item.version }, 'Update {name} to v{version}')}
                    disabled={!state.permitted || !projectId}
                    loading={updatingId === item.identity}
                    onClick={() => { void handleUpdate(item); }}
                  >
                    {t('plugins.common.update', undefined, 'Update')}
                  </UIButton>
                )}
                {state.page ? <UIButton size="small" onClick={() => navigate(state.page!.route)}>{t('plugins.common.open', undefined, 'Open')}</UIButton>
                  : !(item.kind === 'plugin' && isUpdateAvailable(state.entry.version, item.version))
                    && <span>{t('plugins.common.installed', undefined, 'Installed')}</span>}
              </div>
            ) : !state.available ? <span className={styles.meta}>{t('plugins.discover.statusUnavailable', undefined, 'Installation status unavailable')}</span>
              : <UIButton size="small" aria-label={t('plugins.discover.installAria', { name: item.name }, 'Install {name}')}
                  disabled={!state.permitted || (getKindDescriptor(item.kind).targetScope === 'project' && !projectId) || (item.source === 'registry' && !trusted)}
                  loading={reviewing === item.identity} onClick={() => { void install(item); }}>{t('plugins.common.install', undefined, 'Install')}</UIButton>}
          </div>
        </article>;
      })}</div>}
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
    </section>
  );
}
