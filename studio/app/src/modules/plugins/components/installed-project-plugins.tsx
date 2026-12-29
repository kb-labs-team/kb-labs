import * as React from 'react';
import {
  UIEmptyState,
  UIErrorState,
  UIButton,
  UISkeletonTable,
  UISwitch,
  UITable,
  UITag,
  UIText,
  useAsyncAction,
  type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import {
  useProjectPlugins,
  useSetProjectPluginEnabled,
  useUninstallProjectPlugin,
} from '@kb-labs/studio-data-client';
import type { ProjectPluginEntry } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './installed-project-plugins.module.css';

export function InstalledProjectPlugins() {
  const { t } = useLocale();
  const { projectId } = useProjectContext();
  const { projectPlugins: source } = useDataSources();
  const { data: plugins, isLoading, isError, refetch } = useProjectPlugins(source, projectId);
  const setEnabled = useSetProjectPluginEnabled(source, projectId);
  const uninstallPlugin = useUninstallProjectPlugin(source, projectId);

  const toggleAction = useAsyncAction(
    async (plugin: ProjectPluginEntry, enabled: boolean) => {
      await setEnabled.mutateAsync({ packageId: plugin.id, enabled });
    },
    {
      successMessage: (_, plugin, enabled) => (
        enabled
          ? t('plugins.installed.enabledToast', { id: plugin.id }, 'Enabled {id}')
          : t('plugins.installed.disabledToast', { id: plugin.id }, 'Disabled {id}')
      ),
      fallbackError: t('plugins.installed.updateError', undefined, 'Failed to update the plugin'),
    },
  );

  const uninstallAction = useAsyncAction(
    async (packageId: string) => {
      await uninstallPlugin.mutateAsync(packageId);
    },
    {
      successMessage: (_, packageId) => t('plugins.installed.uninstalledToast', { id: packageId }, 'Uninstalled {id} from this project'),
      fallbackError: t('plugins.installed.uninstallError', undefined, 'Failed to uninstall the plugin'),
    },
  );

  const handleToggle = React.useCallback(
    (plugin: ProjectPluginEntry, enabled: boolean) => {
      void toggleAction.run(plugin, enabled);
    },
    [toggleAction],
  );

  const handleUninstall = React.useCallback(
    (packageId: string) => {
      void uninstallAction.run(packageId);
    },
    [uninstallAction],
  );

  const columns: UITableColumn<ProjectPluginEntry>[] = [
    {
      key: 'id',
      title: t('plugins.common.plugin', undefined, 'Plugin'),
      dataIndex: 'id',
      render: (_value, plugin) => (
        <div>
          <div>{plugin.id}</div>
          <div className={styles.version}>{plugin.version}</div>
        </div>
      ),
    },
    {
      key: 'source',
      title: t('plugins.common.source', undefined, 'Source'),
      dataIndex: 'source',
      render: (_value, plugin) => <UITag>{plugin.source}</UITag>,
    },
    {
      key: 'enabled',
      title: t('plugins.common.enabled', undefined, 'Enabled'),
      width: 100,
      render: (_value, plugin) => (
        <UISwitch
          checked={plugin.enabled}
          loading={setEnabled.isPending}
          onChange={(checked) => handleToggle(plugin, checked)}
        />
      ),
    },
    {
      key: 'actions',
      title: '',
      width: 120,
      render: (_value, plugin) => (
        <UIButton variant="text" danger loading={uninstallPlugin.isPending} onClick={() => handleUninstall(plugin.id)}>
          {t('plugins.common.remove', undefined, 'Remove')}
        </UIButton>
      ),
    },
  ];

  return (
    <section aria-labelledby="installed-plugins-heading">
      <div className={styles.header}>
        <div>
          <UIText as="h2" id="installed-plugins-heading" variant="section-title">{t('plugins.installed.pluginsTitle', undefined, 'Plugins')}</UIText>
          <UIText as="p" variant="body-sm" color="secondary" className={styles.subtitle}>{t('plugins.installed.pluginsSubtitle', undefined, 'Installed in the selected project.')}</UIText>
        </div>
      </div>
      {!projectId ? (
        <UIEmptyState
          title={t('plugins.installed.pluginsSelectProjectTitle', undefined, 'Select a project')}
          description={t('plugins.installed.pluginsSelectProjectDesc', undefined, 'Choose a registered project to see and manage its installed plugins.')}
        />
      ) : isLoading ? (
        <UISkeletonTable columns={['2fr', '120px', '100px', '90px']} rows={4} />
      ) : isError ? (
        <UIErrorState
          layout="panel"
          title={t('plugins.installed.pluginsUnavailable', undefined, 'Plugins unavailable')}
          description={t('plugins.installed.pluginsProjectUnavailableDesc', undefined, 'Installed plugins for this project could not be loaded. Try again when the Gateway is available.')}
          onRetry={() => { void refetch(); }}
          showRetry
          retryText={t('plugins.common.retry', undefined, 'Retry')}
        />
      ) : !plugins || plugins.length === 0 ? (
        <UIEmptyState
          title={t('plugins.installed.pluginsEmpty', undefined, 'No plugins installed')}
          description={t('plugins.installed.pluginsEmptyDesc', undefined, 'Open the marketplace to find a package for this project.')}
        />
      ) : (
        <UITable<ProjectPluginEntry>
          columns={columns}
          dataSource={plugins}
          rowKey="id"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(plugin) => (
            <div className={styles.mobileCard}>
              <div className={styles.mobileRow}>
                <div className={styles.mobileBody}>
                  <div className={styles.mobileTitle}>{plugin.id}</div>
                  <div className={styles.mobileVersion}>{plugin.version}</div>
                </div>
                <UISwitch
                  checked={plugin.enabled}
                  loading={setEnabled.isPending}
                  onChange={(checked) => handleToggle(plugin, checked)}
                />
              </div>
              <div className={styles.mobileRow}>
                <UITag>{plugin.source}</UITag>
                <UIButton variant="text" size="small" danger loading={uninstallPlugin.isPending} onClick={() => handleUninstall(plugin.id)}>
                  {t('plugins.common.remove', undefined, 'Remove')}
                </UIButton>
              </div>
            </div>
          )}
        />
      )}
    </section>
  );
}
