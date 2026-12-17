import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UIMessage, UIModal } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { runMarketplaceOperation } from './marketplace-operation';
import { useAuth } from '@/auth/auth-provider';
import { canManagePackage } from '../model/marketplace-access';

export function MarketplaceRemovalDialog({ request, onClose }: {
  request: { identity: string; name: string } | null;
  onClose: () => void;
}) {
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
    UIMessage.open({ key: operationKey, type: 'loading', content: `Removing ${request.name} from ${projectName}`, duration: 0 });
    try {
      await runMarketplaceOperation(operationKey,
        () => sources.projectPlugins.uninstallPlugin(target, request.identity),
        () => {
          void queryClient.invalidateQueries({ queryKey: ['projectPlugins', target] });
          void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
        });
      UIMessage.open({ key: operationKey, type: 'success', content: `Removed ${request.name} from ${projectName}` });
      if (mounted.current && generation.current === current) onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not remove the plugin.';
      UIMessage.open({ key: operationKey, type: 'error', content: `Could not remove ${request.name}: ${message}`, duration: 8 });
      if (mounted.current && generation.current === current) setError(message);
    } finally {
      if (generation.current === current) {
        submitted.current = false;
        if (mounted.current) setPending(false);
      }
    }
  };

  return <UIModal open={!!request} title={`Remove ${request?.name ?? 'plugin'}?`}
    onCancel={close} closable maskClosable={!pending}
    footer={<>
      <UIButton onClick={close}>{pending ? 'Continue in background' : 'Cancel'}</UIButton>
      <UIButton danger variant="primary" loading={pending} disabled={!projectId || !canRemove} onClick={() => { void confirm(); }}>Confirm removal</UIButton>
    </>}>
    {request && <>
      <p>Remove <strong>{request.name}</strong> from <strong>{projectName ?? 'the selected project'}</strong>?</p>
      <p><code>{request.identity}</code></p>
      {error && <UIAlert variant="error" message={error} showIcon />}
    </>}
  </UIModal>;
}
