import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { UIButton, UIModal, UIAlert, UIMessage } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useAuth } from '@/auth/auth-provider';
import { runMarketplaceOperation } from './marketplace-operation';
import { canManagePackage } from '../model/marketplace-access';
import { getKindDescriptor, type PackageKind } from '../model/marketplace-catalog';
import {
  PermissionDiffGate,
  PluginTrustMatrixNotice,
  computePermissionDiff,
} from './permission-diff-gate';
import styles from './marketplace-install-dialog.module.css';

export interface MarketplaceInstallRequest {
  kind: PackageKind;
  identity: string;
  name: string;
  version?: string;
  permissions?: string[];
  previousPermissions?: string[];
  source: 'gateway' | 'registry' | 'direct';
  trusted?: boolean;
}

const operationNameKeys: Record<string, { key: string; fallback: string }> = {
  'fs.read': { key: 'plugins.install.opFsRead', fallback: 'File read' },
  'fs.write': { key: 'plugins.install.opFsWrite', fallback: 'File write' },
  'env.read': { key: 'plugins.install.opEnvRead', fallback: 'Environment read' },
  'env.write': { key: 'plugins.install.opEnvWrite', fallback: 'Environment write' },
};

function groupPermissions(
  permissions: string[],
  t: ReturnType<typeof useLocale>['t'],
) {
  const groups = new Map<string, { label: string; values: string[] }>();
  const standalone: string[] = [];
  const platform: string[] = [];
  const limits: string[] = [];
  for (const permission of permissions) {
    const separator = permission.indexOf(': ');
    const operation = separator < 0 ? '' : permission.slice(0, separator);
    const meta = Object.hasOwn(operationNameKeys, operation) ? operationNameKeys[operation] : undefined;
    if (!meta) {
      if (permission.startsWith('platform.')) platform.push(permission);
      else if (permission.startsWith('quotas.')) limits.push(permission);
      else standalone.push(permission);
      continue;
    }
    let group = groups.get(operation);
    if (!group) {
      group = { label: `${t(meta.key, undefined, meta.fallback)} (${operation})`, values: [] };
      groups.set(operation, group);
    }
    group.values.push(permission.slice(separator + 2));
  }
  if (platform.length) groups.set('platform', { label: t('plugins.install.platformAccess', undefined, 'Platform'), values: platform });
  if (limits.length) groups.set('quotas', { label: t('plugins.install.resourceLimits', undefined, 'Resource limits'), values: limits });
  if (standalone.length) groups.set('', { label: t('plugins.install.otherAccess', undefined, 'Other access'), values: standalone });
  return [...groups.values()];
}

export function MarketplaceInstallReview({ request, projectName, projectId }: {
  request: MarketplaceInstallRequest;
  projectName: string | null;
  projectId: string | null;
}) {
  const { t } = useLocale();
  const isPlatform = getKindDescriptor(request.kind).targetScope === 'platform';
  const groups = groupPermissions(request.permissions ?? [], t);
  const sourceText = request.source === 'registry'
    ? (request.trusted
      ? t('plugins.source.trustedRegistry', undefined, 'Trusted Registry')
      : t('plugins.source.registry', undefined, 'Registry'))
    : request.source === 'gateway'
      ? t('plugins.source.gatewayManifest', undefined, 'Gateway manifest')
      : t('plugins.source.packageSpec', undefined, 'Package specification');
  return <div className={styles.review}>
    <dl className={styles.facts}>
      <div className={styles.fact}>
        <dt>{t('plugins.install.target', undefined, 'Target')}</dt>
        <dd><strong className={styles.target}>{isPlatform ? t('plugins.scope.platform', undefined, 'Platform') : projectName ?? t('plugins.install.selectProject', undefined, 'Select a project')}</strong>
          {!isPlatform && projectId && projectName !== projectId && <code className={styles.projectId}>{projectId}</code>}
        </dd>
      </div>
      <div className={styles.fact}><dt>{t('plugins.install.package', undefined, 'Package')}</dt><dd><code>{request.identity}</code></dd></div>
      <div className={styles.fact}><dt>{request.source === 'gateway' ? t('plugins.detail.manifestVersion', undefined, 'Manifest version') : t('plugins.common.version', undefined, 'Version')}</dt><dd>{request.version ?? t('plugins.install.latestResolved', undefined, 'Latest resolved release')}</dd></div>
      <div className={styles.fact}><dt>{t('plugins.common.source', undefined, 'Source')}</dt><dd>{sourceText}</dd></div>
    </dl>
    <section className={styles.permissions} aria-labelledby="install-declared-permissions">
      <h3 id="install-declared-permissions">{t('plugins.install.declaredPermissions', undefined, 'Declared permissions')}</h3>
      {groups.length > 0 && <dl className={styles.facts}>
        {groups.map(({ label, values }) => <div className={styles.fact} key={label}>
          <dt>{label}</dt>
          <dd><ul className={styles.values}>{values.map((value, index) => <li key={index}><code>{value}</code></li>)}</ul></dd>
        </div>)}
      </dl>}
      {!groups.length && <p className={styles.empty}>{t('plugins.install.noneDeclared', undefined, 'None declared or unavailable')}</p>}
    </section>
  </div>;
}

export function MarketplaceInstallDialog({ request, previousPermissions, onClose }: {
  request: MarketplaceInstallRequest | null;
  previousPermissions?: string[];
  onClose: () => void;
}) {
  const { t } = useLocale();
  const sources = useDataSources();
  const auth = useAuth();
  const { projectId } = useProjectContext();
  const { data: projects } = useProjects(sources.projects);
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approvalKey = request ? `${request.identity}@${request.version ?? 'latest'}` : null;
  const [approvedKey, setApprovedKey] = useState<string | null>(null);
  const diffApproved = approvalKey !== null && approvedKey === approvalKey;
  useEffect(() => {
    setApprovedKey(null);
  }, [approvalKey]);
  const submitted = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const effectivePreviousPermissions = previousPermissions ?? request?.previousPermissions;
  const hasPreviousPermissions = effectivePreviousPermissions !== undefined;
  const permissionDiff = computePermissionDiff(
    effectivePreviousPermissions ?? [],
    request?.permissions ?? [],
  );
  const requiresDiffApproval = hasPreviousPermissions && permissionDiff.added.length > 0;
  const projectName = projects?.find((project) => project.id === projectId)?.name ?? projectId;
  const allowed = !!request && (getKindDescriptor(request.kind).targetScope === 'platform' || !!projectId)
    && canManagePackage(auth, request.kind)
    && (request.source !== 'registry' || request.trusted === true)
    && (request.kind !== 'adapter' || request.source === 'registry')
    && (!requiresDiffApproval || diffApproved);

  const close = () => {
    generation.current += 1;
    submitted.current = false;
    setPending(false);
    setError(null);
    setApprovedKey(null);
    onClose();
  };

  const confirm = async () => {
    if (!request || !allowed || submitted.current) return;
    const target = getKindDescriptor(request.kind).targetScope === 'project' ? projectId : null;
    const current = ++generation.current;
    const spec = request.source === 'registry' && request.version
      ? `${request.identity}@${request.version}` : request.identity;
    const operationKey = `install:${request.kind}:${target ?? 'platform'}:${spec}`;
    const destination = target ? projectName ?? target : t('plugins.install.thePlatform', undefined, 'the platform');
    UIMessage.open({ key: operationKey, type: 'loading', content: t('plugins.install.installing', { name: request.name, destination }, 'Installing {name} for {destination}'), duration: 0 });
    submitted.current = true;
    setPending(true);
    setError(null);
    const execute = () => {
      if (request.kind === 'adapter') return sources.marketplaceRegistry.installAdapter(spec);
      if (!target) return Promise.reject(new Error(t('plugins.install.selectProjectBeforePlugin', undefined, 'Select a project before installing a plugin.')));
      return request.source === 'registry'
        ? sources.marketplaceRegistry.installPlugin(target, spec)
        : sources.projectPlugins.installPlugin(target, spec);
    };
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: ['projectPlugins', target ?? ''] });
      void queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] });
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'inventory', 'platform', 'adapters'] });
    };
    const reportFailure = (err: unknown, background: boolean) => {
      const message = err instanceof Error ? err.message : t('plugins.install.failed', undefined, 'Package installation failed.');
      const hint = err instanceof KBError ? err.hint : undefined;
      UIMessage.open({
        key: operationKey, type: 'error', duration: 8,
        content: <span>{t('plugins.install.couldNotInstall', { name: request.name, destination, message }, 'Could not install {name} for {destination}. {message}')}{hint ? ` ${hint}` : ''}
          {background && <UIButton size="small" variant="link" onClick={() => { void retryInBackground(); }}>{t('plugins.common.retry', undefined, 'Retry')}</UIButton>}
        </span>,
      });
    };
    const retryInBackground = async () => {
      UIMessage.open({ key: operationKey, type: 'loading', content: t('plugins.install.installing', { name: request.name, destination }, 'Installing {name} for {destination}'), duration: 0 });
      try {
        await runMarketplaceOperation(operationKey, execute, refresh);
        UIMessage.open({ key: operationKey, type: 'success', content: t('plugins.install.installed', { name: request.name, destination }, 'Installed {name} for {destination}') });
      } catch (err) { reportFailure(err, true); }
    };
    try {
      await runMarketplaceOperation(operationKey, execute, refresh);
      UIMessage.open({ key: operationKey, type: 'success', content: t('plugins.install.installed', { name: request.name, destination }, 'Installed {name} for {destination}') });
      if (mounted.current && generation.current === current) {
        setApprovedKey(null);
        onClose();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('plugins.install.failed', undefined, 'Package installation failed.');
      reportFailure(err, !mounted.current || generation.current !== current);
      if (mounted.current && generation.current === current) {
        setError(err instanceof KBError && err.hint ? `${message} ${err.hint}` : message);
      }
    } finally {
      if (generation.current === current) {
        submitted.current = false;
        if (mounted.current) setPending(false);
      }
    }
  };

  return (
    <UIModal open={!!request} title={t('plugins.install.title', { name: request?.name ?? t('plugins.kind.package', undefined, 'package') }, 'Install {name}')} width={600} onCancel={close}
      closable maskClosable={!pending}
      footer={<>
        <UIButton onClick={close}>{pending ? t('plugins.common.continueInBackground', undefined, 'Continue in background') : t('plugins.common.cancel', undefined, 'Cancel')}</UIButton>
        <UIButton variant="primary" loading={pending} disabled={!allowed} onClick={() => { void confirm(); }}>{t('plugins.install.confirm', undefined, 'Confirm install')}</UIButton>
      </>}>
      {request && <>
        <MarketplaceInstallReview request={request} projectName={projectName} projectId={projectId} />
        <div className={styles.noticeStack}>
          {hasPreviousPermissions && (
            <PermissionDiffGate
              key={approvalKey ?? undefined}
              previousPermissions={effectivePreviousPermissions}
              nextPermissions={request.permissions ?? []}
              approved={diffApproved}
              onApprovalChange={(next) => setApprovedKey(next && approvalKey ? approvalKey : null)}
            />
          )}
          <PluginTrustMatrixNotice />
          {request.source === 'registry' && request.trusted !== true && <UIAlert variant="warning" message={t('plugins.detail.installUnavailable', undefined, 'Installation unavailable')} description={t('plugins.detail.trustedRegistryRequired', undefined, 'A trusted Registry URL and signing key are required.')} showIcon />}
          {getKindDescriptor(request.kind).targetScope === 'project' && !projectId && <UIAlert variant="warning" message={t('plugins.install.selectProjectBefore', undefined, 'Select a project before installing.')} showIcon />}
          {!canManagePackage(auth, request.kind) && <UIAlert variant="warning" message={request.kind === 'adapter' ? t('plugins.install.platformWriteRequired', undefined, 'Platform write permission is required.') : t('plugins.install.pluginWriteRequired', undefined, 'Plugin write permission is required.')} showIcon />}
          {error && <UIAlert variant="error" message={error} showIcon />}
        </div>
      </>}
    </UIModal>
  );
}
