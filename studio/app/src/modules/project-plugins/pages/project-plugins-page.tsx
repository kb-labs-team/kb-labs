/**
 * @module @kb-labs/studio-app/modules/project-plugins/pages/project-plugins-page
 *
 * Per-project plugin enable/disable (stage 6, second slice). Studio only
 * calls the host's `/api/v1/plugins` API — it never touches
 * `.kb/marketplace.lock` itself.
 */

import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  UIEmptyState,
  UIButton,
  UIInput,
  UIMessage,
  UIPage,
  UIPageHeader,
  UIAlert,
  UISkeleton,
  UISwitch,
  UITable,
  UITag,
  type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectPlugins, useSetProjectPluginEnabled, useInstallProjectPlugin, useUninstallProjectPlugin } from '@kb-labs/studio-data-client';
import type { ProjectPluginEntry } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useProjectContext } from '@/providers/project-context-provider';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import {
  canOpenPluginSettings,
  resolvePluginSettingsTarget,
} from '@/modules/plugins/utils/plugin-settings-navigation';

export function ProjectPluginsPage() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const { registry } = useRegistryV2();
  const { projectId } = useProjectContext();
  const [spec, setSpec] = React.useState('');
  const { projectPlugins: source } = useDataSources();
  const { data: plugins, isLoading } = useProjectPlugins(source, projectId);
  const setEnabled = useSetProjectPluginEnabled(source, projectId);
  const installPlugin = useInstallProjectPlugin(source, projectId);
  const uninstallPlugin = useUninstallProjectPlugin(source, projectId);
  const [installError, setInstallError] = React.useState<{ message: string; hint?: string } | null>(null);

  const handleToggle = React.useCallback(
    async (plugin: ProjectPluginEntry, enabled: boolean) => {
      try {
        await setEnabled.mutateAsync({ packageId: plugin.id, enabled });
        UIMessage.success(
          enabled
            ? t('plugins.projectPlugins.enabledToast', { id: plugin.id }, 'Enabled {id}')
            : t('plugins.projectPlugins.disabledToast', { id: plugin.id }, 'Disabled {id}'),
        );
      } catch (error) {
        UIMessage.error(error instanceof Error ? error.message : t('plugins.projectPlugins.updateError', undefined, 'Failed to update the plugin'));
      }
    },
    [setEnabled, t],
  );

  const handleInstall = React.useCallback(async () => {
    const requested = spec.trim();
    if (!projectId || !requested) {return;}
    try {
      setInstallError(null);
      await installPlugin.mutateAsync(requested);
      setSpec('');
      UIMessage.success(t('plugins.projectPlugins.installedToast', { spec: requested }, 'Installed {spec} for this project'));
    } catch (error) {
      setInstallError({
        message: error instanceof KBError ? error.message : t('plugins.projectPlugins.installError', undefined, 'Could not install the requested plugin.'),
        ...(error instanceof KBError && error.hint ? { hint: error.hint } : {}),
      });
    }
  }, [installPlugin, projectId, spec, t]);

  const handleUninstall = React.useCallback(async (packageId: string) => {
    try {
      await uninstallPlugin.mutateAsync(packageId);
      UIMessage.success(t('plugins.projectPlugins.uninstalledToast', { id: packageId }, 'Uninstalled {id} from this project'));
    } catch (error) {
      UIMessage.error(error instanceof Error ? error.message : t('plugins.projectPlugins.uninstallError', undefined, 'Failed to uninstall the plugin'));
    }
  }, [uninstallPlugin, t]);

  const columns: UITableColumn<ProjectPluginEntry>[] = [
    {
      key: 'id',
      title: t('plugins.common.plugin', undefined, 'Plugin'),
      dataIndex: 'id',
      render: (_value, plugin) => (
        <div>
          <div>{plugin.id}</div>
          <div style={{ opacity: 0.6, fontSize: 12 }}>{plugin.version}</div>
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
      key: 'scope',
      title: t('plugins.common.scope', undefined, 'Scope'),
      dataIndex: 'scope',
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
      width: 220,
      render: (_value, plugin) => {
        const settingsTarget = canOpenPluginSettings(plugin.settingsMeta)
          ? resolvePluginSettingsTarget(plugin.id, plugin.settingsMeta!, registry.plugins)
          : undefined;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {settingsTarget && (
              <UIButton
                variant="text"
                onClick={() => navigate(settingsTarget)}
              >
                {t('plugins.projectPlugins.settings', undefined, 'Settings')}
              </UIButton>
            )}
            <UIButton variant="text" danger loading={uninstallPlugin.isPending} onClick={() => handleUninstall(plugin.id)}>
              {t('plugins.projectPlugins.uninstall', undefined, 'Uninstall')}
            </UIButton>
          </div>
        );
      },
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('plugins.projectPlugins.title', undefined, 'Plugins')}
        description={t('plugins.projectPlugins.description', undefined, 'Enable or disable plugins for the selected project.')}
        actions={(
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <UIInput
              aria-label={t('plugins.projectPlugins.specAria', undefined, 'Plugin package and version')}
              placeholder="@scope/plugin@1.2.3"
              value={spec}
              onChange={setSpec}
              style={{ width: 240 }}
            />
            <UIButton variant="primary" disabled={!projectId || !spec.trim()} loading={installPlugin.isPending} onClick={handleInstall}>
              {t('plugins.projectPlugins.install', undefined, 'Install')}
            </UIButton>
          </div>
        )}
      />
      {installError && (
        <UIAlert
          variant="error"
          message={installError.message}
          description={installError.hint}
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}
      {!projectId ? null : isLoading ? (
        <UISkeleton active lines={4} />
      ) : !plugins || plugins.length === 0 ? (
        <UIEmptyState
          title={t('plugins.projectPlugins.emptyTitle', undefined, 'No plugins found')}
          description={t('plugins.projectPlugins.emptyDesc', undefined, 'This project has no plugins in its marketplace.lock yet.')}
        />
      ) : (
        <UITable<ProjectPluginEntry>
          columns={columns}
          dataSource={plugins}
          rowKey="id"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(plugin) => (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{plugin.id}</div>
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{plugin.version}</div>
            </div>
          )}
        />
      )}
    </UIPage>
  );
}
