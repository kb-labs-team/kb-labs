import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIInputSearch,
  UISkeleton,
  UIEmptyState,
  UIErrorState,
  UIRow,
  UICol,
  UIPage,
  UIPageHeader,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { useManifestI18nBundle } from '@/i18n/use-manifest-i18n';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import { MarketplaceCard } from '../components/marketplace-card';

type SurfaceFilter = 'all' | 'cli' | 'studio' | 'rest';

export function AvailablePluginsPage() {
  const { locale, t } = useLocale();
  const { projectId } = useProjectContext();
  const manifestI18n = useManifestI18nBundle(projectId, locale);
  const navigate = useNavigate();
  const { plugins: pluginsSource } = useDataSources();

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [plugins, setPlugins] = useState<PluginManifestEntry[]>([]);
  const [search, setSearch] = useState('');
  const [surfaceFilter, setSurfaceFilter] = useState<SurfaceFilter>('all');

  const loadPlugins = useCallback(async () => {
    try {
      setLoading(true);
      setLoadFailed(false);
      const result = await pluginsSource.getPlugins();
      setPlugins(result.manifests);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [pluginsSource]);

  useEffect(() => { loadPlugins(); }, [loadPlugins]);

  const counts = useMemo(() => ({
    all: plugins.length,
    cli: plugins.filter(p => (p.manifest.cli?.commands?.length ?? 0) > 0).length,
    studio: plugins.filter(p => (p.manifest.studio?.pages?.length ?? 0) > 0).length,
    rest: plugins.filter(p => (p.manifest.rest?.routes?.length ?? 0) > 0).length,
  }), [plugins]);

  const filtered = useMemo(() => {
    return plugins.filter(p => {
      const m = p.manifest;
      if (search) {
        const q = search.toLowerCase();
        const localized = locale !== 'en' ? manifestI18n[p.pluginId]?.manifest?.display : undefined;
        const text = [m.id, m.display?.name, m.display?.description, localized?.name, localized?.description, ...(m.display?.tags ?? [])].join(' ').toLowerCase();
        if (!text.includes(q)) {return false;}
      }
      if (surfaceFilter === 'cli' && !((m.cli?.commands?.length ?? 0) > 0)) {return false;}
      if (surfaceFilter === 'studio' && !((m.studio?.pages?.length ?? 0) > 0)) {return false;}
      if (surfaceFilter === 'rest' && !((m.rest?.routes?.length ?? 0) > 0)) {return false;}
      return true;
    });
  }, [plugins, search, surfaceFilter, locale, manifestI18n]);

  const handleClick = (plugin: PluginManifestEntry) => {
    navigate(`/marketplace/${encodeURIComponent(plugin.pluginId)}`);
  };

  const surfaceChips: { key: SurfaceFilter; label: string; count: number }[] = [
    { key: 'cli',    label: t('plugins.available.surfaceCli', undefined, 'CLI'),       count: counts.cli },
    { key: 'studio', label: t('plugins.available.surfaceStudio', undefined, 'Studio UI'), count: counts.studio },
    { key: 'rest',   label: t('plugins.available.surfaceRest', undefined, 'REST API'),  count: counts.rest },
  ];

  if (loading) {
    return (
      <UIPage>
        <UISkeleton active avatar lines={6} />
      </UIPage>
    );
  }

  if (loadFailed) {
    return (
      <UIPage>
        <UIPageHeader
          title={t('plugins.marketplace.title', undefined, 'Marketplace')}
          description={t('plugins.available.catalogStatus', undefined, 'Plugin catalog status')}
        />
        <UIErrorState
          layout="panel"
          title={t('plugins.available.unavailableTitle', undefined, 'Marketplace unavailable')}
          description={t('plugins.available.unavailableDesc', undefined, 'The plugin catalog could not be loaded. Try again when the Gateway is available.')}
          onRetry={loadPlugins}
          showRetry
          retryText={t('plugins.common.retry', undefined, 'Retry')}
        />
      </UIPage>
    );
  }

  return (
    <UIPage>
      <UIPageHeader
        title={t('plugins.marketplace.title', undefined, 'Marketplace')}
        description={t('plugins.available.subtitle', { count: counts.all }, "{count, plural, one {# plugin} other {# plugins}} in this Gateway's runtime registry")}
      />

      {/* Filters bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 20, flexWrap: 'wrap' }}>

        {/* Surface chips */}
        <div style={{ display: 'flex', gap: 6 }}>
          {surfaceChips.map(chip => {
            const active = surfaceFilter === chip.key;
            return (
              <UITag
                key={chip.key}
                variant={active ? 'info' : 'neutral'}
                onClick={() => setSurfaceFilter(active ? 'all' : chip.key)}
              >
                {chip.label} <span style={{ opacity: 0.7 }}>{chip.count}</span>
              </UITag>
            );
          })}
        </div>

        {/* Search — pushed to the right */}
        <div style={{ marginLeft: 'auto' }}>
          <UIInputSearch
            placeholder={t('plugins.available.searchPlaceholder', undefined, 'Search extensions...')}
            value={search}
            onChange={e => setSearch(e.target.value)}
            allowClear
            style={{ width: 260 }}
          />
        </div>
      </div>

      {/* Grid */}
      {filtered.length === 0 ? (
        <UIEmptyState
          description={search
            ? t('plugins.available.emptySearch', undefined, 'No extensions match your search')
            : t('plugins.available.empty', undefined, 'No extensions found')}
          style={{ marginTop: 48 }}
        />
      ) : (
        <UIRow gutter={[16, 16]}>
          {filtered.map(plugin => (
            <UICol key={plugin.pluginId} xs={24} sm={12} xl={8}>
              <MarketplaceCard plugin={plugin} manifestI18n={manifestI18n} onClick={() => handleClick(plugin)} />
            </UICol>
          ))}
        </UIRow>
      )}
    </UIPage>
  );
}
