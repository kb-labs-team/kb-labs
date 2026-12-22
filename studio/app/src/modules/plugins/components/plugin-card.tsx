import {
  UICard,
  UITag,
  UISpace,
  UITypographyText,
  UITypographyParagraph,
  UITooltip,
  UIIcon,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import type { ManifestI18nMap } from '@/utils/plugin-navigation';

interface PluginCardProps {
  plugin: PluginManifestEntry;
  onClick: () => void;
  manifestI18n?: ManifestI18nMap;
}

export function PluginCard({ plugin, onClick, manifestI18n }: PluginCardProps) {
  const { locale, t } = useLocale();
  const { manifest } = plugin;
  const display = manifest.display;
  const localizedDisplay = locale !== 'en' ? manifestI18n?.[plugin.pluginId]?.manifest?.display : undefined;
  const name = localizedDisplay?.name || display?.name || manifest.id;
  const description = localizedDisplay?.description || display?.description;

  const cliCount = manifest.cli?.commands.length ?? 0;
  const restCount = manifest.rest?.routes.length ?? 0;
  const workflowCount = manifest.workflows?.handlers.length ?? 0;
  const jobCount = manifest.jobs?.handlers.length ?? 0;

  const hasPermissions = !!manifest.permissions;
  const requiresPlatform = manifest.platform?.requires && manifest.platform.requires.length > 0;
  const hasValidationErrors = plugin.validation && !plugin.validation.valid;

  return (
    <UICard
      hoverable
      onClick={onClick}
    >
      <UISpace direction="vertical" size="small" style={{ width: '100%', flex: 1 }}>
        {/* Header: Icon + Name */}
        <UISpace align="center" style={{ width: '100%' }}>
          <span style={{ fontSize: 18, lineHeight: 1, flexShrink: 0, opacity: display?.icon ? 1 : 0.4 }}>
            {display?.icon || <UIIcon name="AppstoreOutlined" />}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <UITypographyText strong>
              {name}
            </UITypographyText>
            <br />
            <UITypographyText type="secondary">
              v{manifest.version}
            </UITypographyText>
          </div>
        </UISpace>

        {/* Description */}
        {description && (
          <UITypographyParagraph
            type="secondary"
            ellipsis={{ rows: 2, tooltip: description }}
          >
            {description}
          </UITypographyParagraph>
        )}

        {/* Tags */}
        {display?.tags && display.tags.length > 0 && (
          <div style={{ marginBottom: 8 }}>
            {display.tags.slice(0, 3).map((tag) => (
              <UITag key={tag}>
                {tag}
              </UITag>
            ))}
            {display.tags.length > 3 && (
              <UITag>+{display.tags.length - 3}</UITag>
            )}
          </div>
        )}

        {/* Capabilities */}
        <UISpace wrap size={4}>
          {cliCount > 0 && (
            <UITooltip title={t('plugins.card.cliTooltip', { count: cliCount }, '{count, plural, one {# CLI command} other {# CLI commands}}')}>
              <UITag icon={<UIIcon name="CodeOutlined" />} variant="info">
                {cliCount}
              </UITag>
            </UITooltip>
          )}
          {restCount > 0 && (
            <UITooltip title={t('plugins.card.restTooltip', { count: restCount }, '{count, plural, one {# REST route} other {# REST routes}}')}>
              <UITag icon={<UIIcon name="ApiOutlined" />} variant="success">
                {restCount}
              </UITag>
            </UITooltip>
          )}
          {workflowCount > 0 && (
            <UITooltip title={t('plugins.card.workflowTooltip', { count: workflowCount }, '{count, plural, one {# workflow} other {# workflows}}')}>
              <UITag icon={<UIIcon name="NodeIndexOutlined" />} variant="default">
                {workflowCount}
              </UITag>
            </UITooltip>
          )}
          {jobCount > 0 && (
            <UITooltip title={t('plugins.card.jobTooltip', { count: jobCount }, '{count, plural, one {# scheduled job} other {# scheduled jobs}}')}>
              <UITag icon={<UIIcon name="ClockCircleOutlined" />} variant="warning">
                {jobCount}
              </UITag>
            </UITooltip>
          )}
        </UISpace>

        {/* Indicators */}
        <UISpace wrap size={4} style={{ marginTop: 'auto' }}>
          {hasValidationErrors && (
            <UITooltip title={t('plugins.card.validationErrorsTooltip', { count: plugin.validation!.errors.length }, '{count, plural, one {# validation error} other {# validation errors}}')}>
              <UITag icon={<UIIcon name="CloseCircleOutlined" />} variant="error">{t('plugins.card.invalid', undefined, 'Invalid')}</UITag>
            </UITooltip>
          )}
          {hasPermissions && (
            <UITooltip title={t('plugins.card.requiresPermissions', undefined, 'Requires permissions')}>
              <UITag icon={<UIIcon name="WarningOutlined" />} variant="warning">{t('plugins.card.permissionsTag', undefined, 'Permissions')}</UITag>
            </UITooltip>
          )}
          {requiresPlatform && (
            <UITooltip title={t('plugins.card.requiresTooltip', { requires: manifest.platform!.requires!.join(', ') }, 'Requires: {requires}')}>
              <UITag icon={<UIIcon name="CheckCircleOutlined" />} variant="info">{t('plugins.card.platformTag', undefined, 'Platform')}</UITag>
            </UITooltip>
          )}
        </UISpace>
      </UISpace>
    </UICard>
  );
}
