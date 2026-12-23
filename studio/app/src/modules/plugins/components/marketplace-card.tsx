import { UICard, UITag, UITooltip, UIButton, UIIcon } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import type { ManifestI18nMap } from '@/utils/plugin-navigation';

interface MarketplaceCardProps {
  plugin: PluginManifestEntry;
  onClick: () => void;
  manifestI18n?: ManifestI18nMap;
}

const SURFACE_CONFIG = [
  { key: 'cli', labelKey: 'plugins.card.cli', fallback: 'CLI', icon: <UIIcon name="wrench" size="xs" />, getCount: (m: any) => m.cli?.commands?.length ?? 0 },
  { key: 'studio', labelKey: 'plugins.card.studio', fallback: 'Studio', icon: <UIIcon name="layout" size="xs" />, getCount: (m: any) => m.studio?.pages?.length ?? 0 },
  { key: 'rest', labelKey: 'plugins.card.rest', fallback: 'REST', icon: <UIIcon name="plug" size="xs" />, getCount: (m: any) => m.rest?.routes?.length ?? 0 },
  { key: 'workflows', labelKey: 'plugins.card.workflows', fallback: 'Workflows', icon: <UIIcon name="zap" size="xs" />, getCount: (m: any) => m.workflows?.handlers?.length ?? 0 },
  { key: 'jobs', labelKey: 'plugins.card.jobs', fallback: 'Jobs', icon: <UIIcon name="clock" size="xs" />, getCount: (m: any) => m.jobs?.handlers?.length ?? 0 },
];

export function MarketplaceCard({ plugin, onClick, manifestI18n }: MarketplaceCardProps) {
  const { locale, t } = useLocale();
  const { manifest } = plugin;
  const display = manifest.display;
  const localizedDisplay = locale !== 'en' ? manifestI18n?.[plugin.pluginId]?.manifest?.display : undefined;

  const surfaces = SURFACE_CONFIG.filter(s => s.getCount(manifest) > 0);
  const hasPermWarning = !!manifest.permissions;
  const hasError = plugin.validation && !plugin.validation.valid;

  const name = localizedDisplay?.name || display?.name || manifest.id;
  const description = localizedDisplay?.description || display?.description;
  const iconLetter = name.charAt(0).toUpperCase();

  const title = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
      <span
        style={{
          width: 28, height: 28, borderRadius: 8, flexShrink: 0,
          background: 'var(--bg-tertiary)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)',
          fontFamily: 'var(--font-heading)',
        }}
      >
        {iconLetter}
      </span>
      <div style={{ minWidth: 0, overflow: 'hidden' }}>
        <div style={{
          fontSize: 14, fontWeight: 600, color: 'var(--text-primary)',
          lineHeight: 1.3, whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden',
        }}>
          {name}
        </div>
        <div
          title={manifest.id}
          style={{ fontSize: 11, color: 'var(--text-tertiary)', overflowWrap: 'anywhere' }}
        >
          {manifest.id}
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>v{manifest.version}</div>
      </div>
    </div>
  );

  const extra = hasError ? (
    <UITag variant="error">{t('plugins.card.invalid', undefined, 'Invalid')}</UITag>
  ) : (
    <UITag variant="neutral">{t('plugins.card.catalogEntry', undefined, 'Catalog entry')}</UITag>
  );

  return (
    <UICard
      title={title}
      extra={extra}
      hoverable
      status={hasError ? 'error' : 'default'}
      onClick={onClick}
    >
      <div style={{
        fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.55,
        display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
        overflow: 'hidden', flex: 1,
      }}>
        {description || t('plugins.card.noDescription', undefined, 'No description')}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {surfaces.map(s => {
            const label = t(s.labelKey, undefined, s.fallback);
            return (
              <UITooltip key={s.key} title={t('plugins.card.surfaceTooltip', { count: s.getCount(manifest), label }, '{count} {label}')}>
                <UITag variant="neutral" icon={s.icon}>
                  {label}
                </UITag>
              </UITooltip>
            );
          })}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {hasPermWarning && (
            <UITooltip title={t('plugins.card.requiresPermissions', undefined, 'Requires permissions')}>
              <UIIcon name="alert-triangle" size="xs" color="warning" />
            </UITooltip>
          )}
          <UIButton
            size="small"
            onClick={e => { e.stopPropagation(); onClick(); }}
          >
            {t('plugins.card.open', undefined, 'Open')}
          </UIButton>
        </div>
      </div>
    </UICard>
  );
}
