import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UIMessage, UIModal } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { runMarketplaceOperation } from './marketplace-operation';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';

export function MarketplaceRemovalDialog({ request, onClose }: {
  request: { identity: string; name: string } | null;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const sources = useDataSources();
  const canRemove = canManagePackage(useAuth(), 'plugin');
  const { projectId } = useProjectContext();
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
  const projectName = projects?.find((project) => project.id === projectId)?.name ?? projectId;

  const close = () => {
    generation.current += 1;
    submitted.current = false;
    setPending(false);
    setError(null);
    onClose();
  };

  const confirm = async () => {
    if (!request || !projectId || !canRemove || submitted.current) return;
    const target = projectId;
    const current = ++generation.current;
    const operationKey = `remove:${target}:${request.identity}`;
    submitted.current = true;
    setPending(true);
    setError(null);
    const targetProject = projectName ?? t('plugins.remove.selectedProject', undefined, 'the selected project');
    UIMessage.open({ key: operationKey, type: 'loading', content: t('plugins.remove.removing', { name: request.name, project: targetProject }, 'Removing {name} from {project}'), duration: 0 });
    try {
      await runMarketplaceOperation(operationKey,
        () => sources.projectPlugins.uninstallPlugin(target, request.identity),
        () => {
          void queryClient.invalidateQueries({ queryKey: ['projectPlugins', target] });
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        });
      UIMessage.open({ key: operationKey, type: 'success', content: t('plugins.remove.removed', { name: request.name, project: targetProject }, 'Removed {name} from {project}') });
      if (mounted.current && generation.current === current) onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : t('plugins.remove.failed', undefined, 'Could not remove the plugin.');
      UIMessage.open({ key: operationKey, type: 'error', content: t('plugins.remove.couldNotRemove', { name: request.name, message }, 'Could not remove {name}: {message}'), duration: 8 });
      if (mounted.current && generation.current === current) setError(message);
    } finally {
      if (generation.current === current) {
        submitted.current = false;
        if (mounted.current) setPending(false);
      }
    }
  };

  return <UIModal open={!!request} title={t('plugins.remove.title', { name: request?.name ?? t('plugins.kind.plugin', undefined, 'plugin') }, 'Remove {name}?')}
    onCancel={close} closable maskClosable={!pending}
    footer={<>
      <UIButton onClick={close}>{pending ? t('plugins.common.continueInBackground', undefined, 'Continue in background') : t('plugins.common.cancel', undefined, 'Cancel')}</UIButton>
      <UIButton danger variant="primary" loading={pending} disabled={!projectId || !canRemove} onClick={() => { void confirm(); }}>{t('plugins.remove.confirm', undefined, 'Confirm removal')}</UIButton>
    </>}>
    {request && <>
      <p>{t('plugins.remove.confirmPrefix', undefined, 'Remove ')}<strong>{request.name}</strong>{t('plugins.remove.confirmMiddle', undefined, ' from ')}<strong>{projectName ?? t('plugins.remove.selectedProject', undefined, 'the selected project')}</strong>?</p>
      <p><code>{request.identity}</code></p>
      {error && <UIAlert variant="error" message={error} showIcon />}
    </>}
  </UIModal>;
}
