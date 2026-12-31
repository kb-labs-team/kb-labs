import { createElement, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { usePlatformAdapters, usePluginsRegistry } from '@kb-labs/studio-data-client';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import {
  UICard,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UISkeletonList,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { AVAILABLE_ICONS } from '@/components/ui';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { getInventoryKind, packageDisplayName } from '@/modules/plugins/model/marketplace-catalog';
import { useManifestI18nBundle } from '../../../i18n/use-manifest-i18n';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useOptionalProjectContext } from '../../../providers/project-context-provider';
import { useRegistryV2 } from '../../../providers/registry-v2-provider';
import styles from './InstalledAppsWidget.module.css';

interface InstalledAppItem {
  pluginId: string;
  name: string;
  version?: string;
  route: string;
  iconKey?: string;
}

function resolveIconKey(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find((candidate) => candidate !== undefined && Boolean(AVAILABLE_ICONS[candidate]));
}

export function InstalledAppsWidget() {
  const { locale, t } = useLocale();
  const auth = useAuth();
  const canViewMarketplace = getStudioAccess(auth).canViewMarketplace;
  const { compareText } = useFormatters();
  const sources = useDataSources();
  const projectCtx = useOptionalProjectContext();
  const manifestI18n = useManifestI18nBundle(projectCtx?.projectId ?? null, locale);
  const { registry, loading: registryLoading, error: registryError, refreshRegistry } = useRegistryV2();
  const pluginsQuery = usePluginsRegistry(sources.plugins);
  const adaptersQuery = usePlatformAdapters(sources.marketplaceInventory);

  const apps = useMemo<InstalledAppItem[]>(() => {
    const items: InstalledAppItem[] = [];
    for (const plugin of registry.plugins) {
      const staticPage = plugin.pages.find((page) => !page.route.includes(':'));
      if (!staticPage) {
        continue;
      }
      const localizedName = locale !== 'en'
        ? manifestI18n[plugin.pluginId]?.manifest?.display?.name
        : undefined;
      const name = localizedName
        ?? plugin.displayName
        ?? packageDisplayName(plugin.pluginId, 'plugin');
      items.push({
        pluginId: plugin.pluginId,
        name,
        version: plugin.pluginVersion,
        route: staticPage.route,
        iconKey: resolveIconKey(plugin.menus[0]?.icon, plugin.pages[0]?.icon),
      });
    }
    return items.sort((a, b) => compareText(a.name, b.name));
  }, [registry.plugins, manifestI18n, locale, compareText]);

  const pluginsCount = !pluginsQuery.isError && Array.isArray(pluginsQuery.data?.manifests)
    ? pluginsQuery.data.manifests.length
    : null;
  const adaptersCount = !adaptersQuery.isError && Array.isArray(adaptersQuery.data)
    ? adaptersQuery.data.filter((item) => getInventoryKind(item.primaryKind, 'adapter') === 'adapter').length
    : null;

  const summaryParts: string[] = [];
  if (pluginsCount !== null) {
    summaryParts.push(
      t(
        'dashboard.apps.pluginsCount',
        { count: pluginsCount },
        `${pluginsCount} ${pluginsCount === 1 ? 'plugin' : 'plugins'}`,
      ),
    );
  }
  if (adaptersCount !== null) {
    summaryParts.push(
      t(
        'dashboard.apps.adaptersCount',
        { count: adaptersCount },
        `${adaptersCount} ${adaptersCount === 1 ? 'adapter' : 'adapters'}`,
      ),
    );
  }

  const title = (
    <div className={styles.header}>
      <span className={styles.title}>{t('dashboard.apps.title', undefined, 'Apps')}</span>
      {summaryParts.length > 0 && (
        <span className={styles.summary}>{summaryParts.join(' · ')}</span>
      )}
    </div>
  );

  return (
    <UICard title={title} className={styles.card} data-testid="dashboard-installed-apps">
      {registryLoading && apps.length === 0 ? (
        <UISkeletonList
          rows={4}
          avatar="square"
          trailing="meta"
          bordered={false}
          compact
          label={t('dashboard.apps.loading', undefined, 'Loading apps…')}
        />
      ) : registryError && apps.length === 0 ? (
        <UIErrorState
          title={t('dashboard.apps.errorTitle', undefined, 'Apps unavailable')}
          description={t('dashboard.apps.errorDescription', undefined, 'Installed Studio apps could not be loaded.')}
          showRetry
          retryText={t('dashboard.common.retry', undefined, 'Retry')}
          onRetry={() => { void refreshRegistry().catch(() => undefined); }}
        />
      ) : apps.length === 0 ? (
        <UIEmptyState
          compact
          icon={<UIIcon name="blocks" size="base" />}
          description={t('dashboard.apps.empty', undefined, 'No Studio apps installed for this project yet.')}
        />
      ) : (
        <div className={styles.list}>
          {apps.map((app) => {
            const Icon = app.iconKey ? AVAILABLE_ICONS[app.iconKey] : undefined;
            return (
              <Link key={app.pluginId} to={app.route} className={styles.row}>
                <span className={styles.rowIcon} aria-hidden="true">
                  {Icon ? createElement(Icon) : <UIIcon name="blocks" size="base" />}
                </span>
                <span className={styles.identity}>
                  <span className={styles.name}>{app.name}</span>
                  <UITooltip title={app.pluginId}>
                    <span className={styles.meta}>{app.pluginId}</span>
                  </UITooltip>
                </span>
                {app.version && <span className={styles.version}>{app.version}</span>}
              </Link>
            );
          })}
        </div>
      )}

      {canViewMarketplace && (
        <footer className={styles.footer}>
          <span className={styles.footerNote}>
            {t('dashboard.apps.footerNote', undefined, 'CLI plugins and adapters live in Marketplace')}
          </span>
          <Link to="/marketplace" className={styles.footerLink}>
            <UIIcon name="store" size="xs" />
            <span>{t('dashboard.apps.openMarketplace', undefined, 'Open Marketplace')}</span>
          </Link>
        </footer>
      )}
    </UICard>
  );
}
