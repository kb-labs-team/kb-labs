import {
  UITable,
  UITag,
  UISpace,
  UITypographyText,
  UITooltip,
  UIIcon,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { UITableColumn } from '@kb-labs/studio-ui-kit';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import type { ManifestI18nMap } from '@/utils/plugin-navigation';

interface PluginTableProps {
  plugins: PluginManifestEntry[];
  onPluginClick: (plugin: PluginManifestEntry) => void;
  manifestI18n?: ManifestI18nMap;
}

export function PluginTable({ plugins, onPluginClick, manifestI18n }: PluginTableProps) {
  const { locale, t } = useLocale();
  const columns: UITableColumn<PluginManifestEntry>[] = [
    {
      title: t('plugins.common.plugin', undefined, 'Plugin'),
      key: 'id',
      width: 250,
      fixed: 'left',
      render: (_value, record) => {
        const { display } = record.manifest;
        const id = record.manifest.id;
        const localized = locale !== 'en' ? manifestI18n?.[record.pluginId]?.manifest?.display : undefined;
        return (
          <UISpace>
            <span style={{ fontSize: 20 }}>{display?.icon || ''}</span>
            <div>
              <UITypographyText strong>{localized?.name || display?.name || id}</UITypographyText>
              <br />
              <UITypographyText type="secondary" style={{ fontSize: 12 }}>
                {id}
              </UITypographyText>
            </div>
          </UISpace>
        );
      },
    },
    {
      title: t('plugins.common.version', undefined, 'Version'),
      key: 'version',
      width: 100,
      render: (_value, record) => (
        <UITypographyText code>{record.manifest.version}</UITypographyText>
      ),
    },
    {
      title: t('plugins.common.description', undefined, 'Description'),
      key: 'description',
      ellipsis: true,
      render: (_value, record) => {
        const localized = locale !== 'en' ? manifestI18n?.[record.pluginId]?.manifest?.display : undefined;
        const desc = localized?.description || record.manifest.display?.description;
        return (
          <UITooltip title={desc}>
            <UITypographyText type="secondary">{desc || '--'}</UITypographyText>
          </UITooltip>
        );
      },
    },
    {
      title: t('plugins.card.cli', undefined, 'CLI'),
      key: 'cli',
      width: 80,
      align: 'center',
      render: (_, record) => {
        const count = record.manifest.cli?.commands.length ?? 0;
        return count > 0 ? (
          <UITooltip title={t('plugins.card.commandCountTooltip', { count }, '{count, plural, one {# command} other {# commands}}')}>
            <UITag icon={<UIIcon name="CodeOutlined" />} variant="info">
              {count}
            </UITag>
          </UITooltip>
        ) : (
          <UITypographyText type="secondary">--</UITypographyText>
        );
      },
    },
    {
      title: t('plugins.card.rest', undefined, 'REST'),
      key: 'rest',
      width: 80,
      align: 'center',
      render: (_, record) => {
        const count = record.manifest.rest?.routes.length ?? 0;
        return count > 0 ? (
          <UITooltip title={t('plugins.card.routeCountTooltip', { count }, '{count, plural, one {# route} other {# routes}}')}>
            <UITag icon={<UIIcon name="ApiOutlined" />} variant="success">
              {count}
            </UITag>
          </UITooltip>
        ) : (
          <UITypographyText type="secondary">--</UITypographyText>
        );
      },
    },
    {
      title: t('plugins.card.workflows', undefined, 'Workflows'),
      key: 'workflows',
      width: 100,
      align: 'center',
      render: (_, record) => {
        const count = record.manifest.workflows?.handlers.length ?? 0;
        return count > 0 ? (
          <UITooltip title={t('plugins.card.handlerCountTooltip', { count }, '{count, plural, one {# handler} other {# handlers}}')}>
            <UITag icon={<UIIcon name="NodeIndexOutlined" />} variant="default">
              {count}
            </UITag>
          </UITooltip>
        ) : (
          <UITypographyText type="secondary">--</UITypographyText>
        );
      },
    },
    {
      title: t('plugins.card.jobs', undefined, 'Jobs'),
      key: 'jobs',
      width: 80,
      align: 'center',
      render: (_, record) => {
        const count = record.manifest.jobs?.handlers.length ?? 0;
        return count > 0 ? (
          <UITooltip title={t('plugins.card.jobCountTooltip', { count }, '{count, plural, one {# job} other {# jobs}}')}>
            <UITag icon={<UIIcon name="ClockCircleOutlined" />} variant="warning">
              {count}
            </UITag>
          </UITooltip>
        ) : (
          <UITypographyText type="secondary">--</UITypographyText>
        );
      },
    },
    {
      title: t('plugins.common.flags', undefined, 'Flags'),
      key: 'flags',
      width: 180,
      render: (_, record) => (
        <UISpace wrap size={4}>
          {record.manifest.permissions && (
            <UITooltip title={t('plugins.card.requiresPermissions', undefined, 'Requires permissions')}>
              <UITag icon={<UIIcon name="WarningOutlined" />} variant="warning" style={{ fontSize: 11 }}>
                {t('plugins.card.permsShort', undefined, 'Perms')}
              </UITag>
            </UITooltip>
          )}
          {record.manifest.platform?.requires && record.manifest.platform.requires.length > 0 && (
            <UITooltip title={t('plugins.card.requiresTooltip', { requires: record.manifest.platform.requires.join(', ') }, 'Requires: {requires}')}>
              <UITag icon={<UIIcon name="CheckCircleOutlined" />} variant="info" style={{ fontSize: 11 }}>
                {t('plugins.card.platformTag', undefined, 'Platform')}
              </UITag>
            </UITooltip>
          )}
          {record.manifest.display?.tags?.slice(0, 2).map((tag) => (
            <UITag key={tag} style={{ fontSize: 11 }}>
              {tag}
            </UITag>
          ))}
        </UISpace>
      ),
    },
  ];

  return (
    <UITable
      columns={columns}
      dataSource={plugins}
      rowKey="pluginId"
      pagination={{
        pageSize: 20,
      }}
      onRow={(record) => ({
        onClick: () => onPluginClick(record),
        style: { cursor: 'pointer' },
      })}
    />
  );
}
