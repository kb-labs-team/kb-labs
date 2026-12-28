import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  usePlatformAdapters,
  usePlatformMcpServers,
  usePlatformPlugins,
  useProjectPlugins,
  useSetPlatformPackageEnabled,
  useSetProjectPluginEnabled,
  type MarketplaceInstalledPackage,
} from '@kb-labs/studio-data-client';
import { UIAlert, UIButton, UIConfirmModal, UIIcon, useUIMessage } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import { EmptyState } from '@/components/empty-state';
import { canManageInstalledPackage } from '../model/marketplace-access';
import {
  formatAdapterSlotLabel,
  gatewayCatalogItems,
  getAdapterDisplayName,
  getInventoryKind,
  mcpDetailPath,
  packageDetailPath,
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
import { fetchDependentTriggers, type DependentTriggersResult } from '../api/dependent-triggers';
import styles from './marketplace.module.css';

function RowSkeletonList({ count = 3, ariaLabel }: { count?: number; ariaLabel: string }) {
  return (
    <div className={styles.skeletonWrap} role="status" aria-label={ariaLabel}>
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} className={styles.skeletonRow} aria-hidden>
          <span className={styles.skeletonMark} />
          <div className={styles.skeletonBody}>
            <span className={`${styles.skeletonLine} ${styles.skeletonLineShort}`} />
            <span className={`${styles.skeletonLine} ${styles.skeletonLineMid}`} />
          </div>
          <span className={styles.skeletonAction} />
        </div>
      ))}
    </div>
  );
}

function matches(query: string, ...values: string[]) {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) { return true; }
  return values.some(value => value.toLowerCase().includes(trimmed));
}

function InstalledPlugins({ query, returnTo }: { query: string; returnTo: string }) {
  const { locale, t } = useLocale();
  const [messageApi, contextHolder] = useUIMessage();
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
    staleTime: 30_000,
    retry: false,
  });
  const enableProject = useSetProjectPluginEnabled(projectPlugins, projectId);
  const enablePlatform = useSetPlatformPackageEnabled(marketplaceInventory);
  const { registry } = useRegistryV2();
  const pendingRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [removing, setRemoving] = useState<MarketplaceRemovalRequest | null>(null);
  const [disableConfirm, setDisableConfirm] = useState<{
    item: MarketplaceInstalledPackage;
    name: string;
    dependent: DependentTriggersResult;
  } | null>(null);

  const catalog = new Map(gatewayCatalogItems(metadata.data?.manifests ?? []).map(item => [item.identity, item]));
  const manifestById = new Map((metadata.data?.manifests ?? []).map(entry => [entry.pluginId, entry.manifest]));

  const rawPlatform = (platformInventory.data ?? []).filter(
    item => getInventoryKind(item.primaryKind, 'plugin') === 'plugin',
  );
  const rawProject = (projectInventory.data ?? []).filter(
    item => getInventoryKind(item.primaryKind, 'plugin') === 'plugin',
  );
  const projectAll = rawProject.filter(item => item.scope !== 'platform');
  const platformFromProject = rawProject.filter(item => item.scope === 'platform');
  const platformSeenIds = new Set(rawPlatform.map(item => item.id));
  const platformAll = [
    ...rawPlatform,
    ...platformFromProject.filter(item => !platformSeenIds.has(item.id)),
  ];
  const platformById = new Map(platformAll.map(item => [item.id, item]));
  const projectById = new Map(projectAll.map(item => [item.id, item]));

  const getPluginName = (id: string) => (
    (locale !== 'en' ? manifestI18n[id]?.manifest?.display?.name : undefined)
    ?? catalog.get(id)?.name
    ?? packageDisplayName(id, 'plugin')
  );
  const getPluginDescription = (id: string) => (
    (locale !== 'en' ? manifestI18n[id]?.manifest?.display?.description : undefined)
    ?? catalog.get(id)?.description
  );

  const projectEntries = projectAll.filter(item =>
    matches(query, item.id, getPluginName(item.id), catalog.get(item.id)?.name ?? ''),
  );
  const platformEntries = platformAll.filter(item =>
    matches(query, item.id, getPluginName(item.id), catalog.get(item.id)?.name ?? ''),
  );

  const totalAll = projectAll.length + platformAll.length;
  const projectInventoryFailed = Boolean(projectId) && projectInventory.isError;
  const platformInventoryFailed = platformInventory.isError;
  const isLoading = (Boolean(projectId) && projectInventory.isLoading) || platformInventory.isLoading;
  const isBothFailed = (Boolean(projectId) ? projectInventoryFailed : true) && platformInventoryFailed;

  const partialFailureMessage = projectInventoryFailed && !platformInventoryFailed
    ? t('plugins.installed.projectPluginsUnavailable', undefined, 'Project plugins could not be loaded.')
    : !projectInventoryFailed && platformInventoryFailed
      ? t('plugins.installed.platformPluginsUnavailable', undefined, 'Platform plugins could not be loaded.')
      : null;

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
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      if (isPlatform) {
        await Promise.all([
          platformInventory.refetch(),
          ...(projectId ? [projectInventory.refetch()] : []),
        ]);
      } else {
        await projectInventory.refetch();
      }
      messageApi.success(
        enabled
          ? t('plugins.installed.enabledToast', { id: getPluginName(id) }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: getPluginName(id) }, 'Disabled {id}'),
      );
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('plugins.installed.updateErrorShort', undefined, 'Could not update the plugin.'));
    } finally {
      pendingRef.current.delete(id);
      setPendingIds(new Set(pendingRef.current));
    }
  }

  async function requestToggle(item: MarketplaceInstalledPackage, enabled: boolean) {
    if (!enabled && projectId) {
      const dependent = await fetchDependentTriggers(projectId, item.id);
      if (dependent.count > 0) {
        setDisableConfirm({
          item,
          name: getPluginName(item.id),
          dependent,
        });
        return;
      }
    }
    await toggle(item, enabled);
  }

  function renderPluginRow(item: MarketplaceInstalledPackage, scope: 'project' | 'platform') {
    const name = getPluginName(item.id);
    const description = getPluginDescription(item.id);
    const registered = registry.plugins.find(plugin => plugin.pluginId === item.id);
    const openPath = item.enabled ? registered?.pages.find(page => !page.route.includes(':'))?.route : undefined;
    const manifest = manifestById.get(item.id);
    const firstCliCommand = manifest?.cli?.commands?.[0]?.path
      ? `kb ${String(manifest.cli.commands[0].path).replace(/:/g, ' ')} --help`
      : undefined;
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
    const isPlatform = scope === 'platform';
    const canMutate = isPlatform
      ? canWritePlatform && Boolean(marketplaceInventory.enablePlatformPackage && marketplaceInventory.disablePlatformPackage)
      : canWriteProject;
    const canRemove = isPlatform
      ? canWritePlatform && Boolean(marketplaceInventory.uninstallPlatformPackage)
      : canWriteProject;
    const shadowsPlatform = !isPlatform && platformById.has(item.id);
    const overriddenByProject = isPlatform && projectById.has(item.id);
    const precedenceBadge = shadowsPlatform ? (
      <span className={styles.slotBadge}>
        {t('plugins.installed.overridesPlatform', undefined, 'Overrides platform')}
      </span>
    ) : overriddenByProject ? (
      <span className={styles.slotBadgeUnbound}>
        {t('plugins.installed.overriddenByProject', undefined, 'Overridden by project')}
      </span>
    ) : undefined;
    const readOnlyLabel = isPlatform && !canMutate
      ? t('plugins.installed.platformManaged', undefined, 'Platform-managed')
      : undefined;

    return (
      <PackageRow
        key={`${scope}:${item.id}`}
        kind="plugin"
        name={name}
        identity={item.id}
        version={item.version || catalog.get(item.id)?.version || undefined}
        {...(item.integrity ? { integrity: item.integrity } : {})}
        {...(icon ? { icon } : {})}
        {...(description ? { description } : {})}
        {...(precedenceBadge ? { precedenceBadge } : {})}
        {...(readOnlyLabel ? { readOnlyLabel } : {})}
        scope={isPlatform ? 'Platform' : 'Project'}
        source={item.source}
        enabled={item.enabled}
        pending={pendingIds.has(item.id)}
        detailPath={shadowsPlatform || overriddenByProject
          ? `${packageDetailPath(item.id, returnTo)}${returnTo ? '&' : '?'}scope=${scope}`
          : packageDetailPath(item.id, returnTo)}
        {...(settingsPath ? { settingsPath } : {})}
        {...(openPath ? { openPath } : {})}
        {...(!openPath && firstCliCommand ? { cliCommand: firstCliCommand } : {})}
        {...(canMutate ? { onToggle: (checked: boolean) => { void requestToggle(item, checked); } } : {})}
        {...(canRemove ? { onRemove: () => setRemoving({ identity: item.id, name, kind: 'plugin', scope, ...(shadowsPlatform ? { shadowsPlatform: true } : {}) }) } : {})}
      />
    );
  }

  if (totalAll === 0 && isLoading) {
    return (
      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2>{t('plugins.installed.projectPluginsTitle', undefined, 'Project plugins')}</h2>
        </div>
        <RowSkeletonList count={3} ariaLabel={t('plugins.installed.pluginsLoading', undefined, 'Loading plugins…')} />
      </section>
    );
  }

  if (totalAll === 0 && isBothFailed) {
    return (
      <section className={styles.section}>
        <EmptyState
          kind="unavailable"
          title={t('plugins.installed.pluginsUnavailable', undefined, 'Plugins unavailable')}
          description={t('plugins.installed.pluginsUnavailableDesc', undefined, 'Installed plugins could not be loaded.')}
          action={{ label: t('plugins.common.retry', undefined, 'Retry'), onClick: retry }}
        />
      </section>
    );
  }

  if (totalAll === 0 && !partialFailureMessage) {
    return (
      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2>{t('plugins.installed.pluginsTitle', undefined, 'Plugins')}</h2>
        </div>
        <p className={styles.empty}>
          {!projectId
            ? t('plugins.installed.pluginsSelectProject', undefined, 'Select a project to view installed plugins.')
            : t('plugins.installed.pluginsEmpty', undefined, 'No plugins installed')}
        </p>
      </section>
    );
  }

  return (
    <>
      {contextHolder}
      {partialFailureMessage && (
        <UIAlert
          variant="warning"
          showIcon
          className={styles.partialFailureAlert}
          message={partialFailureMessage}
          action={(
            <UIButton size="small" variant="text" onClick={retry}>
              {t('plugins.common.retry', undefined, 'Retry')}
            </UIButton>
          )}
        />
      )}

      {projectId && (
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h2>{t('plugins.installed.projectPluginsTitle', undefined, 'Project plugins')}</h2>
              {!projectInventory.isLoading && !projectInventoryFailed && (
                <span className={styles.sectionCount}>{projectEntries.length}</span>
              )}
            </div>
          </div>
          {projectInventory.isLoading ? (
            <RowSkeletonList count={2} ariaLabel={t('plugins.installed.pluginsLoading', undefined, 'Loading plugins…')} />
          ) : projectInventoryFailed ? (
            <p className={styles.empty}>
              {t('plugins.installed.sectionLoadError', undefined, 'Unable to load this section.')}
            </p>
          ) : projectEntries.length === 0 ? (
            <p className={styles.empty}>
              {query
                ? t('plugins.installed.pluginsEmptySearch', undefined, 'No plugins match your search.')
                : t('plugins.installed.projectPluginsEmpty', undefined, 'No project-specific plugins pinned yet.')}
            </p>
          ) : (
            <div className={styles.rows}>
              {projectEntries.map(item => renderPluginRow(item, 'project'))}
            </div>
          )}
        </section>
      )}

      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <h2>{t('plugins.installed.platformPluginsTitle', undefined, 'Platform plugins')}</h2>
            {!platformInventory.isLoading && !platformInventoryFailed && (
              <span className={styles.sectionCount}>{platformEntries.length}</span>
            )}
          </div>
        </div>
        {platformInventory.isLoading ? (
          <RowSkeletonList count={2} ariaLabel={t('plugins.installed.pluginsLoading', undefined, 'Loading plugins…')} />
        ) : platformInventoryFailed ? (
          <p className={styles.empty}>
            {t('plugins.installed.sectionLoadError', undefined, 'Unable to load this section.')}
          </p>
        ) : platformEntries.length === 0 ? (
          <p className={styles.empty}>
            {query
              ? t('plugins.installed.pluginsEmptySearch', undefined, 'No plugins match your search.')
              : t('plugins.installed.platformPluginsEmpty', undefined, 'No platform plugins installed.')}
          </p>
        ) : (
          <div className={styles.rows}>
            {platformEntries.map(item => renderPluginRow(item, 'platform'))}
          </div>
        )}
      </section>

      {removing && <MarketplaceRemovalDialog request={removing} onClose={() => setRemoving(null)} />}
      <UIConfirmModal
        open={Boolean(disableConfirm)}
        title={
          locale.startsWith('ru')
            ? t('plugins.disable.confirmTitle', { name: disableConfirm?.name ?? '' }, `Отключить ${disableConfirm?.name ?? ''}?`)
            : t('plugins.disable.confirmTitle', { name: disableConfirm?.name ?? '' }, `Disable ${disableConfirm?.name ?? ''}?`)
        }
        description={
          disableConfirm ? (
            <div>
              <p>
                {locale.startsWith('ru')
                  ? t(
                      'plugins.disable.dependentTriggersWarning',
                      { count: disableConfirm.dependent.count },
                      `От событий этого плагина зависят ${disableConfirm.dependent.count} активных триггеров. Они встанут на паузу; текущие запуски завершатся штатно.`,
                    )
                  : t(
                      'plugins.disable.dependentTriggersWarning',
                      { count: disableConfirm.dependent.count },
                      `${disableConfirm.dependent.count} active triggers depend on this plugin's events. They will be paused; running workflows will finish normally.`,
                    )}
              </p>
              <ul>
                {disableConfirm.dependent.triggers.map((trigger) => (
                  <li key={trigger.subscriptionId}>
                    {trigger.name}
                    {trigger.event ? ` (${trigger.event})` : ''}
                  </li>
                ))}
              </ul>
            </div>
          ) : null
        }
        confirmLabel={t('plugins.disable.confirmAction', undefined, locale.startsWith('ru') ? 'Отключить' : 'Disable')}
        cancelLabel={t('plugins.common.cancel', undefined, locale.startsWith('ru') ? 'Отмена' : 'Cancel')}
        onCancel={() => setDisableConfirm(null)}
        onConfirm={() => {
          const target = disableConfirm;
          setDisableConfirm(null);
          if (target) {
            void toggle(target.item, false);
          }
        }}
      />
    </>
  );
}

function InstalledAdapters({ query, returnTo }: { query: string; returnTo: string }) {
  const { t } = useLocale();
  const [messageApi, contextHolder] = useUIMessage();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
  const queryClient = useQueryClient();
  const { marketplaceInventory } = useDataSources();
  const inventory = usePlatformAdapters(marketplaceInventory);
  const enablePlatform = useSetPlatformPackageEnabled(marketplaceInventory);
  const canWriteAdapter = canManageInstalledPackage(auth, 'adapter', 'platform');
  const pendingRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(new Set<string>());
  const [removing, setRemoving] = useState<MarketplaceRemovalRequest | null>(null);
  const [disableConfirm, setDisableConfirm] = useState<{
    item: MarketplaceInstalledPackage;
    name: string;
    dependent: DependentTriggersResult;
  } | null>(null);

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
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        },
      );
      await inventory.refetch();
      messageApi.success(
        enabled
          ? t('plugins.installed.enabledToast', { id: getAdapterDisplayName(item) }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: getAdapterDisplayName(item) }, 'Disabled {id}'),
      );
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('plugins.installed.updateErrorAdapter', undefined, 'Could not update the adapter.'));
    } finally {
      pendingRef.current.delete(id);
      setPendingIds(new Set(pendingRef.current));
    }
  }

  return (
    <section className={styles.section}>
      {contextHolder}
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h2>{t('plugins.installed.platformAdaptersTitle', undefined, 'Platform adapters')}</h2>
          {!inventory.isLoading && !inventory.isError && (
            <span className={styles.sectionCount}>{entries.length}</span>
          )}
        </div>
        {canViewPlatform && (
          <Link className={styles.sectionLink} to={PLATFORM_ADMIN_PATHS.ADAPTERS}>
            {t('plugins.adapters.manageSlots', undefined, 'Manage slots')} <UIIcon name="arrow-right" size="xs" />
          </Link>
        )}
      </div>
      {inventory.isLoading ? (
        <RowSkeletonList count={3} ariaLabel={t('plugins.installed.adaptersLoading', undefined, 'Loading adapters…')} />
      ) : inventory.isError ? (
        <EmptyState
          kind="unavailable"
          title={t('plugins.installed.adaptersUnavailable', undefined, 'Adapters unavailable')}
          description={t('plugins.installed.adaptersUnavailableDesc', undefined, 'Installed adapters could not be loaded.')}
          action={{ label: t('plugins.common.retry', undefined, 'Retry'), onClick: () => { void inventory.refetch(); } }}
        />
      ) : entries.length === 0 ? (
        <p className={styles.empty}>
          {query
            ? t('plugins.installed.adaptersEmptySearch', undefined, 'No adapters match your search.')
            : t('plugins.installed.adaptersEmpty', undefined, 'No adapters installed')}
        </p>
      ) : (
        <div className={styles.rows}>
          {entries.map(item => {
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
            return (
              <PackageRow
                key={item.id}
                kind="adapter"
                name={name}
                identity={item.id}
                version={item.version}
                {...(item.integrity ? { integrity: item.integrity } : {})}
                source={item.source}
                {...(item.description ? { description: item.description } : {})}
                badges={badges}
                {...(!canToggle ? { readOnlyLabel: t('plugins.installed.platformManaged', undefined, 'Platform-managed') } : {})}
                enabled={item.enabled}
                pending={pendingIds.has(item.id)}
                detailPath={packageDetailPath(item.id, returnTo)}
                {...(canToggle ? { onToggle: (checked: boolean) => { void toggle(item, checked); } } : {})}
                {...(canRemove ? { onRemove: () => setRemoving({ identity: item.id, name, kind: 'adapter', scope: 'platform', activeSlots }) } : {})}
              />
            );
          })}
        </div>
      )}
      {removing && <MarketplaceRemovalDialog request={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}

function InstalledMcpServers({ query, returnTo }: { query: string; returnTo: string }) {
  const { t } = useLocale();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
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
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h2>{t('plugins.installed.mcpTitle', undefined, 'MCP servers')}</h2>
          <span className={styles.sectionCount}>{servers.length}</span>
        </div>
        {canViewPlatform && (
          <Link className={styles.sectionLink} to={PLATFORM_ADMIN_PATHS.MCP}>
            {t('plugins.installed.manageMcp', undefined, 'Manage MCP')} <UIIcon name="arrow-right" size="xs" />
          </Link>
        )}
      </div>
      {servers.length === 0 ? (
        <p className={styles.empty}>{t('plugins.installed.mcpEmpty', undefined, 'No MCP servers connected yet.')}</p>
      ) : (
        <div className={styles.rows}>
          {servers.map((server) => (
            <article key={server.id} className={styles.row}>
              <PackageMark kind="mcp-server" name={server.name} identity={server.id} icon="plug" />
              <div className={styles.rowIdentity}>
                <Link className={styles.name} to={mcpDetailPath(server.id, returnTo)}>{server.name}</Link>
                <code>{server.id}</code>
              </div>
              <div className={styles.rowMeta}>
                <span>{server.transport.toUpperCase()}</span>
                {server.auth?.type === 'oauth' && <span className={styles.rowSource}>OAuth 2.1</span>}
              </div>
              <div className={styles.rowActions}>
                <Link className={styles.directInstall} to={mcpDetailPath(server.id, returnTo)}>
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
  return (
    <>
      {(kind === 'all' || kind === 'plugin') && <InstalledPlugins query={query} returnTo={returnTo} />}
      {(kind === 'all' || kind === 'adapter') && <InstalledAdapters query={query} returnTo={returnTo} />}
      {(kind === 'all' || kind === 'mcp-server') && <InstalledMcpServers query={query} returnTo={returnTo} />}
    </>
  );
}
