import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UIIcon, UIMessage, UIModal } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import { runMarketplaceOperation } from './marketplace-operation';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { canManageInstalledPackage } from '../model/marketplace-access';
import { formatAdapterSlotLabel, type PackageKind } from '../model/marketplace-catalog';
import { fetchDependentTriggers, type DependentTriggersResult } from '../api/dependent-triggers';
import styles from './marketplace-removal-dialog.module.css';

export interface MarketplaceRemovalRequest {
  identity: string;
  name: string;
  kind?: PackageKind;
  scope?: 'project' | 'platform';
  projectId?: string | null;
  activeSlots?: string[];
  stagedSlots?: string[];
  shadowsPlatform?: boolean;
}

export function MarketplaceRemovalDialog({ request, onClose }: {
  request: MarketplaceRemovalRequest | null;
  onClose: () => void;
}) {
  const { locale, t } = useLocale();
  const isRu = locale.startsWith('ru');
  const navigate = useNavigate();
  const sources = useDataSources();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
  const kind: PackageKind = request?.kind ?? 'plugin';
  const scope: 'project' | 'platform' = request?.scope ?? 'project';
  const isPlatform = scope === 'platform' || kind === 'adapter';
  const canRemove = canManageInstalledPackage(auth, kind, isPlatform ? 'platform' : 'project');
  const { projectId: activeProjectId } = useProjectContext();
  const projectId = request?.projectId ?? activeProjectId;
  const { data: projects } = useProjects(sources.projects);
  const queryClient = useQueryClient();
  const submitted = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dependent, setDependent] = useState<DependentTriggersResult | null>(null);

  useEffect(() => {
    if (!request || !projectId || kind !== 'plugin') {
      setDependent(null);
      return;
    }
    const controller = new AbortController();
    setDependent(null);
    void fetchDependentTriggers(projectId, request.identity, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setDependent(result);
      }
    });
    return () => {
      controller.abort();
    };
  }, [request, projectId, kind]);
  const projectName = projects?.find((project) => project.id === projectId)?.name ?? projectId;
  const targetReady = isPlatform || !!projectId;
  const activeSlots = request?.activeSlots ?? [];
  const stagedSlots = request?.stagedSlots ?? [];
  const boundSlots = [...new Set([...activeSlots, ...stagedSlots])];
  const hasBoundSlots = boundSlots.length > 0;

  const close = () => {
    generation.current += 1;
    submitted.current = false;
    setPending(false);
    setError(null);
    onClose();
  };

  const confirm = async () => {
    if (!request || !targetReady || !canRemove || hasBoundSlots || submitted.current) return;
    const targetScope = isPlatform ? 'platform' : projectId!;
    const current = ++generation.current;
    const operationKey = `remove:${targetScope}:${request.identity}`;
    submitted.current = true;
    setPending(true);
    setError(null);
    const targetProject = projectName ?? t('plugins.remove.selectedProject', undefined, 'the selected project');
    UIMessage.open({
      key: operationKey,
      type: 'loading',
      content: isPlatform
        ? t('plugins.remove.removingPlatform', { name: request.name }, 'Removing {name} from the platform')
        : t('plugins.remove.removing', { name: request.name, project: targetProject }, 'Removing {name} from {project}'),
      duration: 0,
    });
    try {
      const execute = () => {
        if (isPlatform) {
          if (!sources.marketplaceInventory.uninstallPlatformPackage) {
            return Promise.reject(new Error('Platform package removal is not supported by this data source.'));
          }
          return sources.marketplaceInventory.uninstallPlatformPackage(request.identity);
        }
        return sources.projectPlugins.uninstallPlugin(targetScope, request.identity);
      };
      await runMarketplaceOperation(operationKey, execute, () => {
        if (isPlatform) {
          void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'plugins'] });
          void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
        }
        if (projectId) {
          void queryClient.invalidateQueries({ queryKey: ['projectPlugins', projectId] });
        }
        void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
      });
      UIMessage.open({
        key: operationKey,
        type: 'success',
        content: isPlatform
          ? t('plugins.remove.removedPlatform', { name: request.name }, 'Removed {name} from the platform')
          : t('plugins.remove.removed', { name: request.name, project: targetProject }, 'Removed {name} from {project}'),
      });
      if (mounted.current && generation.current === current) onClose();
    } catch (err) {
      const fallback = kind === 'adapter'
        ? t('plugins.remove.failedAdapter', undefined, 'Could not remove the adapter.')
        : t('plugins.remove.failed', undefined, 'Could not remove the plugin.');
      const message = err instanceof Error ? err.message : fallback;
      UIMessage.open({ key: operationKey, type: 'error', content: t('plugins.remove.couldNotRemove', { name: request.name, message }, 'Could not remove {name}: {message}'), duration: 8 });
      if (mounted.current && generation.current === current) setError(message);
    } finally {
      if (generation.current === current) {
        submitted.current = false;
        if (mounted.current) setPending(false);
      }
    }
  };

  const targetLabel = isPlatform
    ? t('plugins.remove.thePlatform', undefined, 'the platform')
    : projectName ?? t('plugins.remove.selectedProject', undefined, 'the selected project');

  return <UIModal open={!!request} title={t('plugins.remove.title', { name: request?.name ?? t('plugins.kind.plugin', undefined, 'plugin') }, 'Remove {name}?')}
    onCancel={close} closable maskClosable={!pending}
    footer={<>
      <UIButton onClick={close}>{pending ? t('plugins.common.continueInBackground', undefined, 'Continue in background') : t('plugins.common.cancel', undefined, 'Cancel')}</UIButton>
      {hasBoundSlots && canViewPlatform && (
        <UIButton
          variant="primary"
          icon={<UIIcon name="sliders-horizontal" size="sm" />}
          onClick={() => { close(); navigate(PLATFORM_ADMIN_PATHS.ADAPTERS); }}
        >
          {t('plugins.remove.openAdapterSlots', undefined, 'Open Adapter Slots')}
        </UIButton>
      )}
      <UIButton danger variant={hasBoundSlots && canViewPlatform ? 'default' : 'primary'} loading={pending} disabled={!targetReady || !canRemove || hasBoundSlots} onClick={() => { void confirm(); }}>{t('plugins.remove.confirm', undefined, 'Confirm removal')}</UIButton>
    </>}>
    {request && <>
      <p>{t('plugins.remove.confirmPrefix', undefined, 'Remove ')}<strong>{request.name}</strong>{t('plugins.remove.confirmMiddle', undefined, ' from ')}<strong>{targetLabel}</strong>?</p>
      <p><code>{request.identity}</code></p>
      {request.shadowsPlatform && (
        <UIAlert
          variant="info"
          showIcon
          message={t('plugins.remove.shadowsPlatformTitle', undefined, 'Platform version will become active')}
          description={t(
            'plugins.remove.shadowsPlatformWarning',
            undefined,
            'This project pin overrides a platform-installed version of the same plugin. Removing it will expose the platform version again.',
          )}
          className={styles.alertGap}
        />
      )}
      {isPlatform && (
        <UIAlert
          variant="warning"
          showIcon
          message={t('plugins.remove.platformWarningTitle', undefined, 'Platform-wide removal')}
          description={kind === 'adapter'
            ? t('plugins.remove.platformAdapterWarning', undefined, 'This adapter is installed at platform scope. Removing it affects the entire platform.')
            : t('plugins.remove.platformPluginWarning', undefined, 'This plugin is installed at platform scope and shared across projects. Removing it affects the entire platform.')}
          className={styles.alertGap}
        />
      )}
      {hasBoundSlots && (
        <UIAlert
          variant="warning"
          showIcon
          message={t('plugins.remove.boundSlotWarningTitle', undefined, 'Bound to active platform slot')}
          description={t(
            'plugins.remove.boundSlotWarning',
            { slots: boundSlots.map(formatAdapterSlotLabel).join(', ') },
            'Currently bound to: {slots}. Reassign or clear these slots in Platform → Adapters, activate the staged config, and then uninstall.',
          )}
          className={styles.alertGap}
        />
      )}
      {dependent && dependent.count > 0 && (
        <UIAlert
          variant="warning"
          showIcon
          className={styles.alertGap}
          message={
            isRu
              ? t(
                  'plugins.remove.dependentTriggersWarning',
                  { count: dependent.count },
                  `От событий этого плагина зависят ${dependent.count} активных триггеров. Они встанут на паузу; текущие запуски завершатся штатно.`,
                )
              : t(
                  'plugins.remove.dependentTriggersWarning',
                  { count: dependent.count },
                  `${dependent.count} active triggers depend on this plugin's events. They will be paused; running workflows will finish normally.`,
                )
          }
          description={
            dependent.triggers.length > 0 ? (
              <ul>
                {dependent.triggers.map((trigger) => (
                  <li key={trigger.subscriptionId}>
                    {trigger.name}
                    {trigger.event ? ` (${trigger.event})` : ''}
                  </li>
                ))}
              </ul>
            ) : undefined
          }
        />
      )}
      {error && <UIAlert variant="error" message={error} showIcon />}
    </>}
  </UIModal>;
}
