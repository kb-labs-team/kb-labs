import { useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { UIButton, UIIcon, UIInput, UIPage, UIPageHeader, UISegmented, UISelect } from '@kb-labs/studio-ui-kit';
import { MarketplaceInstalled } from '../components/marketplace-installed';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { MarketplaceDirectInstallModal } from '../components/marketplace-direct-install-modal';
import { MarketplaceUpdates } from '../components/marketplace-updates';
import { MarketplaceSourcesTrust } from '../components/marketplace-sources-trust';
import { useLocale } from '@kb-labs/studio-hooks';
import { canManagePackage } from '../model/marketplace-access';
import { parseKindFilter, type SourceFilter } from '../model/marketplace-catalog';
import styles from '../components/marketplace.module.css';

export function PluginsPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const canInstallPlugin = canManagePackage(auth, 'plugin');
  const canManageSources = getStudioAccess(auth).canViewPlatform;
  const [installOpen, setInstallOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [discoverCount, setDiscoverCount] = useState<number | null>(null);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const rawTab = params.get('tab');
  const tab = rawTab === 'discover' || rawTab === 'updates' || rawTab === 'sources' ? rawTab : 'installed';
  const kind = parseKindFilter(params.get('kind'));
  const rawSource = params.get('source');
  const source: SourceFilter = rawSource === 'gateway' || rawSource === 'registry' ? rawSource : 'all';
  const query = params.get('q') ?? '';
  const returnTo = location.pathname + location.search;

  function update(values: Record<string, string>, replace = true) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(values)) {
        if (!value || ((key === 'kind' || key === 'source') && value === 'all') || (key === 'tab' && value === 'installed')) next.delete(key);
        else next.set(key, value);
      }
      return next;
    }, { replace });
  }

  const discover = tab === 'discover';
  const updates = tab === 'updates';
  const sources = tab === 'sources';

  const kindOptions = [
    { label: t('plugins.kind.all', undefined, 'All'), value: 'all' },
    { label: t('plugins.kind.plugins', undefined, 'Plugins'), value: 'plugin' },
    { label: t('plugins.kind.adapters', undefined, 'Adapters'), value: 'adapter' },
    { label: t('plugins.kind.mcpServers', undefined, 'MCP servers'), value: 'mcp-server' },
  ];

  function content() {
    if (updates) {
      return <MarketplaceUpdates returnTo={returnTo} />;
    }
    if (sources) {
      return <MarketplaceSourcesTrust addModalOpen={addSourceOpen} onAddModalClose={() => setAddSourceOpen(false)} />;
    }
    return <>
      <div className={styles.toolbar}>
        <div className={styles.searchControl}>
          <UIInput placeholder={t('plugins.marketplace.searchPlaceholder', undefined, 'Search packages')} prefix={<UIIcon name="search" size="sm" color="tertiary" />} value={query} onChange={value => update({ q: value })} allowClear />
        </div>
        <UISegmented aria-label={t('plugins.marketplace.packageKindAria', undefined, 'Package kind')} value={kind}
          options={kindOptions}
          onChange={value => update({ kind: String(value) })} />
        {discover && <div className={styles.sourceControl}><UISelect aria-label={t('plugins.marketplace.packageSourceAria', undefined, 'Package source')} value={source}
          options={[
            { label: t('plugins.source.all', undefined, 'All sources'), value: 'all' },
            { label: t('plugins.source.localInstallation', undefined, 'Available on this installation'), value: 'gateway' },
            { label: t('plugins.source.registry', undefined, 'Registry'), value: 'registry' },
          ]}
          onChange={value => update({ source: String(value) })} /></div>}
        {(query || kind !== 'all' || (discover && source !== 'all')) && (
          <UIButton variant="text" onClick={() => update({ q: '', kind: 'all', source: 'all' })}>{t('plugins.marketplace.resetSearch', undefined, 'Reset filters')}</UIButton>
        )}
        {discover && discoverCount !== null && (
          <span className={styles.toolbarCount} aria-live="polite">
            {t('plugins.discover.resultsCount', { count: discoverCount }, `${discoverCount} packages`)}
          </span>
        )}
      </div>
      {discover ? <MarketplaceDiscover query={query} kind={kind} source={source} returnTo={returnTo} onResultCountChange={setDiscoverCount} />
        : <MarketplaceInstalled query={query} kind={kind} returnTo={returnTo} />}
    </>;
  }

  const pageTitle = discover
    ? t('plugins.marketplace.discover', undefined, 'Discover')
    : updates
      ? t('plugins.marketplace.updates', undefined, 'Updates')
      : sources
        ? t('plugins.marketplace.sourcesTrust', undefined, 'Sources & Trust')
        : t('plugins.marketplace.installed', undefined, 'Installed');

  const pageDescription = discover
    ? t('plugins.marketplace.discoverDescription', undefined, 'Find and install plugins and adapters from configured sources')
    : updates
      ? t('plugins.marketplace.updatesDescription', undefined, 'Review available updates across project plugins, platform plugins, and platform adapters')
      : sources
        ? t('plugins.marketplace.sourcesTrustDescription', undefined, 'Manage configured package registries, signing keys, and local trust grants')
        : t('plugins.marketplace.installedDescription', undefined, 'Manage project plugins, platform plugins, and platform adapters');

  return (
    <UIPage>
      <UIPageHeader
        title={pageTitle}
        description={pageDescription}
        actions={sources ? (canManageSources ? (
          <UIButton variant="primary" onClick={() => setAddSourceOpen(true)}>
            {t('plugins.sources.addButton', undefined, 'Add registry')}
          </UIButton>
        ) : undefined) : (canInstallPlugin ? (
          <UIButton variant="default" icon={<UIIcon name="plus" size="xs" />} onClick={() => setInstallOpen(true)}>
            {t('plugins.marketplace.installAction', undefined, 'Install…')}
          </UIButton>
        ) : undefined)} />
      {content()}
      <MarketplaceDirectInstallModal open={installOpen} onClose={() => setInstallOpen(false)} />
    </UIPage>
  );
}
