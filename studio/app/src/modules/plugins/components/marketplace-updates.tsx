/**
 * Updates (N) view across all three installed scopes (`S-434.4`):
 * Project plugins, Platform plugins, and Platform adapters.
 * Routes updates through MarketplaceInstallDialog / PermissionDiffGate.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  usePlatformAdapters,
  usePlatformPlugins,
  useProjectPlugins,
} from '@kb-labs/studio-data-client';
import { UIAlert, UIButton, UIMessage, UISkeleton, UITag, UITooltip } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useAuth } from '@/auth/auth-provider';
import { getCsrfHeaders } from '@/auth/http-client';
import { canManageInstalledPackage } from '../model/marketplace-access';
import {
  isUpdateAvailable,
  packageDetailPath,
  packageDisplayName,
  registryCatalogItems,
} from '../model/marketplace-catalog';
import { PackageMark } from './marketplace-package-row';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';
import styles from './marketplace.module.css';

interface UpdateCandidate {
  id: string;
  name: string;
  kind: 'plugin' | 'adapter';
  scope: 'project' | 'platform';
  installedVersion: string;
  availableVersion: string;
}

export function useAvailableUpdatesCount(): number {
  const { projectId } = useProjectContext();
  const sources = useDataSources();
  const hasRegistry = Boolean(sources?.marketplaceRegistry?.listPackages);
  const projectInventory = useProjectPlugins(sources.projectPlugins, projectId);
  const platformPlugins = usePlatformPlugins(sources.marketplaceInventory);
  const platformAdapters = usePlatformAdapters(sources.marketplaceInventory);
  const registry = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', 'updates'],
    queryFn: () => sources.marketplaceRegistry.listPackages(),
    enabled: hasRegistry,
    staleTime: 60_000,
    retry: false,
  });

  if (!hasRegistry || !registry.data || projectInventory.isError || platformPlugins.isError || platformAdapters.isError) {
    return 0;
  }
  const latestById = new Map(registryCatalogItems(registry.data).map((pkg) => [pkg.identity, pkg.version]));
  let count = 0;
  for (const item of projectInventory.data ?? []) {
    if (item.scope !== 'platform' && isUpdateAvailable(item.version, latestById.get(item.id))) count++;
  }
  for (const item of platformPlugins.data ?? []) {
    if (isUpdateAvailable(item.version, latestById.get(item.id))) count++;
  }
  for (const item of platformAdapters.data ?? []) {
    if (isUpdateAvailable(item.version, latestById.get(item.id))) count++;
  }
  return count;
}

export function MarketplaceUpdates({ returnTo }: { returnTo: string }) {
  const { t } = useLocale();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const { projectId } = useProjectContext();
  const { projectPlugins, marketplaceInventory, marketplaceRegistry } = useDataSources();
  const projectInventory = useProjectPlugins(projectPlugins, projectId);
  const platformPlugins = usePlatformPlugins(marketplaceInventory);
  const platformAdapters = usePlatformAdapters(marketplaceInventory);
  const registry = useQuery({
    queryKey: ['marketplace', 'registry', 'catalog', 'updates'],
    queryFn: () => marketplaceRegistry.listPackages(),
    staleTime: 60_000,
    retry: false,
  });
  const [selected, setSelected] = useState<MarketplaceInstallRequest | null>(null);
  const [updatingIds, setUpdatingIds] = useState<Set<string>>(() => new Set());

  async function handlePlatformPluginUpdate(item: UpdateCandidate) {
    if (updatingIds.has(item.id)) {
      return;
    }
    setUpdatingIds((prev) => new Set(prev).add(item.id));
    const opKey = `marketplace:update:platform:${item.id}`;
    UIMessage.open({
      key: opKey,
      type: 'loading',
      content: t('plugins.updates.updatingToast', { name: item.name, version: item.availableVersion }, 'Updating {name} to v{version}…'),
      duration: 0,
    });
    try {
      // Platform plugin updates must never target the active project (S-434.4).
      const res = await fetch('/api/v1/marketplace/packages/update', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
        body: JSON.stringify({ scope: 'platform', packageIds: [item.id] }),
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
      await platformPlugins.refetch();
      UIMessage.open({
        key: opKey,
        type: 'success',
        content: t('plugins.discover.updatedToast', { name: item.name, version: item.availableVersion }, 'Updated {name} to v{version}'),
      });
    } catch (err: unknown) {
      UIMessage.open({
        key: opKey,
        type: 'error',
        content: err instanceof Error ? err.message : t('plugins.discover.updateError', { name: item.name }, 'Could not update {name}. Try again.'),
      });
    } finally {
      setUpdatingIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  const isLoading = projectInventory.isLoading || platformPlugins.isLoading || platformAdapters.isLoading || registry.isLoading;
  const latestById = new Map(registryCatalogItems(registry.data ?? []).map((pkg) => [pkg.identity, pkg]));

  const collect = (
    items: Array<{ id: string; version?: string; scope?: string }> | undefined,
    kind: 'plugin' | 'adapter',
    scope: 'project' | 'platform',
  ): UpdateCandidate[] => (items ?? []).flatMap((item) => {
    if (scope === 'project' && item.scope === 'platform') return [];
    const candidate = latestById.get(item.id);
    if (!candidate || !isUpdateAvailable(item.version, candidate.version)) return [];
    return [{
      id: item.id,
      name: candidate.name || packageDisplayName(item.id, kind),
      kind,
      scope,
      installedVersion: item.version || '—',
      availableVersion: candidate.version,
    }];
  });

  const projectUpdates = collect(projectInventory.data, 'plugin', 'project');
  const platformPluginUpdates = collect(platformPlugins.data, 'plugin', 'platform');
  const adapterUpdates = collect(platformAdapters.data, 'adapter', 'platform');
  const total = projectUpdates.length + platformPluginUpdates.length + adapterUpdates.length;

  if (isLoading) {
    return (
      <div className={styles.skeletonWrap} role="status" aria-label={t('plugins.updates.loading', undefined, 'Checking for updates…')}>
        <UISkeleton active lines={3} />
      </div>
    );
  }

  const inventoryError = projectInventory.isError || platformPlugins.isError || platformAdapters.isError;
  if (registry.isError || inventoryError) {
    return (
      <UIAlert
        variant="warning"
        showIcon
        message={registry.isError
          ? t('plugins.updates.unavailable', undefined, 'Could not check Registry for available updates.')
          : t('plugins.updates.inventoryUnavailable', undefined, 'Could not load installed packages to check for updates.')}
        action={(
          <UIButton
            size="small"
            onClick={() => {
              if (registry.isError) { void registry.refetch(); }
              if (projectInventory.isError) { void projectInventory.refetch(); }
              if (platformPlugins.isError) { void platformPlugins.refetch(); }
              if (platformAdapters.isError) { void platformAdapters.refetch(); }
            }}
          >
            {t('plugins.common.retry', undefined, 'Retry')}
          </UIButton>
        )}
      />
    );
  }

  if (total === 0) {
    return (
      <p className={styles.empty}>
        {t('plugins.updates.empty', undefined, 'Everything is up to date across project plugins, platform plugins, and platform adapters.')}
      </p>
    );
  }

  const renderSection = (title: string, items: UpdateCandidate[]) => items.length > 0 && (
    <section className={styles.section}>
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h2>{title}</h2>
          <span className={styles.sectionCount}>{items.length}</span>
        </div>
      </div>
      <div className={styles.rows}>
        {items.map((item) => {
          const canUpdate = canManageInstalledPackage(auth, item.kind, item.scope);
          const isUpdating = updatingIds.has(item.id);
          return (
            <article key={`${item.scope}:${item.kind}:${item.id}`} className={styles.simpleRow}>
              <PackageMark name={item.name} identity={item.id} kind={item.kind} />
              <div className={styles.simpleRowMain}>
                <div className={styles.simpleRowTitle}>
                  <UITooltip title={item.id}>
                    <Link className={styles.name} to={packageDetailPath(item.id, returnTo)}>
                      {item.name}
                    </Link>
                  </UITooltip>
                  <UITag>{item.scope === 'platform' ? t('plugins.scope.platform', undefined, 'Platform') : t('plugins.scope.project', undefined, 'Project')}</UITag>
                </div>
                <div className={styles.simpleRowMeta}>
                  <code>{`${item.installedVersion} → ${item.availableVersion}`}</code>
                </div>
              </div>
              <div className={styles.simpleRowActions}>
                {canUpdate ? (
                  <UIButton
                    size="small"
                    variant="primary"
                    loading={isUpdating}
                    disabled={isUpdating}
                    onClick={() => {
                      if (item.scope === 'platform' && item.kind === 'plugin') {
                        void handlePlatformPluginUpdate(item);
                        return;
                      }
                      setSelected({
                        kind: item.kind,
                        identity: item.id,
                        name: item.name,
                        version: item.availableVersion,
                        source: 'registry',
                        trusted: true,
                        isUpdate: true,
                      });
                    }}
                  >
                    {isUpdating
                      ? t('plugins.updates.updatingAction', undefined, 'Updating…')
                      : t('plugins.updates.updateAction', { version: item.availableVersion }, 'Update to v{version}')}
                  </UIButton>
                ) : (
                  <span className={styles.cardOrigin}>
                    {t('plugins.installed.platformManaged', undefined, 'Platform-managed')}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );

  return (
    <>
      {renderSection(t('plugins.installed.projectPluginsTitle', undefined, 'Project plugins'), projectUpdates)}
      {renderSection(t('plugins.installed.platformPluginsTitle', undefined, 'Platform plugins'), platformPluginUpdates)}
      {renderSection(t('plugins.installed.platformAdaptersTitle', undefined, 'Platform adapters'), adapterUpdates)}
      {selected && <MarketplaceInstallDialog request={selected} onClose={() => setSelected(null)} />}
    </>
  );
}
