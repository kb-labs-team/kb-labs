import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/auth/auth-provider';
import { UIButton, UIIcon, UIInput, UIPage, UIPageHeader, UISegmented, UISelect } from '@kb-labs/studio-ui-kit';
import { MarketplaceInstalled } from '../components/marketplace-installed';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { useLocale } from '@kb-labs/studio-hooks';
import { getKindDescriptor, parseKindFilter, type SourceFilter } from '../model/marketplace-catalog';
import styles from '../components/marketplace.module.css';

export function PluginsPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const canInstallPlugin = auth.status === 'authenticated' && auth.permissions.has(getKindDescriptor('plugin').writePermission);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const tab = params.get('tab') === 'discover' ? 'discover' : 'installed';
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

  const kindOptions = [
    { label: t('plugins.kind.all', undefined, 'All'), value: 'all' },
    { label: t('plugins.kind.plugins', undefined, 'Plugins'), value: 'plugin' },
    { label: t('plugins.kind.adapters', undefined, 'Adapters'), value: 'adapter' },
    { label: t('plugins.kind.mcpServers', undefined, 'MCP servers'), value: 'mcp-server' },
  ];

  function content() {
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
            { label: t('plugins.source.gateway', undefined, 'Gateway'), value: 'gateway' },
            { label: t('plugins.source.registry', undefined, 'Registry'), value: 'registry' },
          ]}
          onChange={value => update({ source: String(value) })} /></div>}
        {(query || kind !== 'all' || (discover && source !== 'all')) && (
          <UIButton variant="text" onClick={() => update({ q: '', kind: 'all', source: 'all' })}>{t('plugins.marketplace.resetSearch', undefined, 'Reset search')}</UIButton>
        )}
      </div>
      {discover ? <MarketplaceDiscover query={query} kind={kind} source={source} returnTo={returnTo} />
        : <MarketplaceInstalled query={query} kind={kind} returnTo={returnTo} />}
    </>;
  }

  return (
    <UIPage>
      <UIPageHeader
        title={t('plugins.marketplace.title', undefined, 'Marketplace')}
        description={t('plugins.marketplace.description', undefined, 'Discover, inspect, and manage Studio plugins and adapters')}
        actions={discover && canInstallPlugin ? (
          <Link className={styles.directInstall} to={`/plugins?returnTo=${encodeURIComponent(returnTo)}`}>{t('plugins.marketplace.installBySpec', undefined, 'Install by package spec')}</Link>
        ) : undefined} />
      {content()}
    </UIPage>
  );
}
