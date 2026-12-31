import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { UIButton, UIModal, UIAlert, UIMessage, UISkeletonKeyValue } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { KBError } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useAuth } from '@/auth/auth-provider';
import { getCsrfHeaders } from '@/auth/http-client';
import { runMarketplaceOperation } from './marketplace-operation';
import { canManagePackage } from '../model/marketplace-access';
import { getKindDescriptor, type PackageKind, type PlatformCompatibilityIssue } from '../model/marketplace-catalog';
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
  compatibilityIssue?: PlatformCompatibilityIssue | null;
  source: 'gateway' | 'registry' | 'direct';
  trusted?: boolean;
  isUpdate?: boolean;
}

interface PlanData {
  permissionsFingerprint?: string;
  targetDigest?: string;
  requiresApproval?: boolean;
  currentPermissions?: string[];
  nextPermissions?: string[];
  addedPermissions?: string[];
  removedPermissions?: string[];
}

function normalizePermissionLabel(value: string): string {
  return value.trim().replace(/^([a-zA-Z0-9_.-]+)\s*:\s*(.+)$/, '$1:$2');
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
  const [planNonce, setPlanNonce] = useState(0);
  const [planState, setPlanState] = useState<{
    key: string | null;
    status: 'idle' | 'loading' | 'ready' | 'error';
    data?: PlanData;
    error?: string;
  }>({ key: null, status: 'idle' });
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
  const needsPlan = Boolean(
    request
    && request.kind !== 'adapter'
    && (request.source === 'registry' || hasPreviousPermissions)
    && (getKindDescriptor(request.kind).targetScope === 'platform' || Boolean(projectId)),
  );
  const planKey = needsPlan && request
    ? `${request.source}:${request.identity}@${request.version ?? 'latest'}:${projectId ?? 'platform'}`
    : null;
  useEffect(() => {
    if (!needsPlan || !request || !planKey) {
      setPlanState({ key: null, status: 'idle' });
      return;
    }
    const controller = new AbortController();
    setPlanState({ key: planKey, status: 'loading' });
    const targetScope = getKindDescriptor(request.kind).targetScope;
    const planUrl = targetScope === 'project'
      ? '/api/v1/plugins/plan'
      : '/api/v1/marketplace/packages/plan';
    void fetch(planUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
      signal: controller.signal,
      body: JSON.stringify({
        canonicalId: request.identity,
        kind: request.kind,
        scope: targetScope,
        ...(targetScope === 'project' && projectId ? { projectId } : {}),
        source: request.source,
        ...(request.version ? { targetVersion: request.version } : {}),
        ...(effectivePreviousPermissions !== undefined ? { currentPermissions: effectivePreviousPermissions } : {}),
        ...(request.permissions !== undefined ? { nextPermissions: request.permissions } : {}),
      }),
    }).then(async (res) => {
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(errBody?.error?.message ?? `Permission plan failed (${res.status})`);
      }
      const body = await res.json() as { data?: PlanData };
      if (!controller.signal.aborted) {
        setPlanState({ key: planKey, status: 'ready', data: body.data ?? {} });
      }
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : t('plugins.install.failed', undefined, 'Package installation failed.');
      setPlanState({ key: planKey, status: 'error', error: message });
    });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey, planNonce]);

  const planReady = !needsPlan || (planState.key === planKey && planState.status === 'ready');
  const planData = planState.key === planKey && planState.status === 'ready' ? planState.data : undefined;
  const displayedNextPermissions = planData
    ? (planData.nextPermissions ?? [])
    : (request?.permissions ?? []);
  const displayedPrevPermissions = hasPreviousPermissions
    ? effectivePreviousPermissions
    : (request?.isUpdate ? (planData?.currentPermissions ?? []) : undefined);
  const isUpgradeFlow = hasPreviousPermissions
    || Boolean(request?.isUpdate)
    || ((planData?.currentPermissions?.length ?? 0) > 0);
  const effectiveAddedPermissions = planData
    ? (planData.addedPermissions ?? [])
    : computePermissionDiff(displayedPrevPermissions ?? [], displayedNextPermissions).added;
  const requiresDiffApproval = isUpgradeFlow && effectiveAddedPermissions.length > 0;
  const projectName = projects?.find((project) => project.id === projectId)?.name ?? projectId;
  const allowed = !!request && (getKindDescriptor(request.kind).targetScope === 'platform' || !!projectId)
    && canManagePackage(auth, request.kind)
    && !request.compatibilityIssue
    && (request.source !== 'registry' || request.trusted === true)
    && (request.kind !== 'adapter' || request.source === 'registry')
    && (!needsPlan || planReady)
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
    const execute = async () => {
      if (request.kind === 'adapter') return sources.marketplaceRegistry.installAdapter(spec);
      if (!target) return Promise.reject(new Error(t('plugins.install.selectProjectBeforePlugin', undefined, 'Select a project before installing a plugin.')));
      if (needsPlan) {
        const reviewedPlan = planData;
        const requiresServerApproval = Boolean(reviewedPlan?.requiresApproval);
        const shouldSendApproval = requiresServerApproval || (requiresDiffApproval && diffApproved);
        // Unconditionally guard against approving any permission not rendered for review (fresh installs AND upgrades).
        if (requiresServerApproval) {
          const shownSet = new Set(displayedNextPermissions.map(normalizePermissionLabel));
          const unseen = (reviewedPlan?.addedPermissions ?? []).filter((perm) => !shownSet.has(normalizePermissionLabel(perm)));
          if (unseen.length > 0) {
            throw new Error(
              t(
                'plugins.install.unseenPermissions',
                { perms: unseen.join(', ') },
                'The Registry returned permissions that were not shown for review: {perms}. Reload and review before installing.',
              ),
            );
          }
        }
        if (shouldSendApproval) {
          const permissionsFingerprint = reviewedPlan?.permissionsFingerprint;
          if (!permissionsFingerprint) {
            throw new Error(t('plugins.install.failed', undefined, 'Package installation failed.'));
          }
          const endpoint = request.source === 'registry' ? '/api/v1/plugins/install-from-registry' : '/api/v1/plugins/install';
          const installRes = await fetch(endpoint, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
            body: JSON.stringify({
              projectId: target,
              spec,
              currentPermissions: displayedPrevPermissions ?? [],
              nextPermissions: displayedNextPermissions,
              permissionApproval: {
                approved: true,
                permissionsFingerprint,
                ...(reviewedPlan?.targetDigest ? { targetDigest: reviewedPlan.targetDigest } : {}),
                canonicalId: request.identity,
                scope: 'project',
                projectId: target,
              },
            }),
          });
          if (!installRes.ok) {
            if (installRes.status === 409 && mounted.current) {
              // Permissions drifted since review; reset approval and reload authoritative plan.
              setApprovedKey(null);
              setPlanNonce((n) => n + 1);
            }
            const installErr = await installRes.json().catch(() => ({})) as { error?: { message?: string; hint?: string } };
            const msg = installErr?.error?.message ?? t('plugins.install.failed', undefined, 'Package installation failed.');
            throw new Error(installErr?.error?.hint ? `${msg} ${installErr.error.hint}` : msg);
          }
          return installRes.json().catch(() => undefined);
        }
      }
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
        <MarketplaceInstallReview request={{ ...request, permissions: displayedNextPermissions }} projectName={projectName} projectId={projectId} />
        <div className={styles.noticeStack}>
          {needsPlan && planState.status === 'loading' && (
            <UISkeletonKeyValue rows={3} bordered={false} />
          )}
          {needsPlan && planState.status === 'error' && (
            <UIAlert
              variant="error"
              showIcon
              message={planState.error ?? t('plugins.install.failed', undefined, 'Package installation failed.')}
              action={(
                <UIButton size="small" onClick={() => setPlanNonce((n) => n + 1)}>
                  {t('plugins.common.retry', undefined, 'Retry')}
                </UIButton>
              )}
            />
          )}
          {isUpgradeFlow && (!needsPlan || planReady) && (
            <PermissionDiffGate
              key={approvalKey ?? undefined}
              previousPermissions={displayedPrevPermissions ?? []}
              nextPermissions={displayedNextPermissions}
              approved={diffApproved}
              onApprovalChange={(next) => setApprovedKey(next && approvalKey ? approvalKey : null)}
            />
          )}
          <PluginTrustMatrixNotice />
          {request.compatibilityIssue && (
            <UIAlert
              variant="warning"
              showIcon
              message={request.compatibilityIssue.requiredRange
                ? t('plugins.discover.incompatibleRange', { range: request.compatibilityIssue.requiredRange }, 'Requires platform {range}')
                : t('plugins.discover.incompatibleGeneric', undefined, 'Incompatible with platform')}
              description={request.compatibilityIssue.reason
                ?? (request.compatibilityIssue.requiredRange && request.compatibilityIssue.currentVersion
                  ? t(
                    'plugins.detail.incompatibleBannerDesc',
                    { range: request.compatibilityIssue.requiredRange, current: request.compatibilityIssue.currentVersion },
                    'This package requires platform {range}, but this installation is running v{current}. Update the platform before installing.',
                  )
                  : t(
                    'plugins.detail.incompatibleBannerTitle',
                    undefined,
                    'This package is not compatible with the current platform version.',
                  ))}
            />
          )}
          {request.source === 'registry' && request.trusted !== true && <UIAlert variant="warning" message={t('plugins.detail.installUnavailable', undefined, 'Installation unavailable')} description={t('plugins.detail.trustedRegistryRequired', undefined, 'A trusted Registry URL and signing key are required.')} showIcon />}
          {getKindDescriptor(request.kind).targetScope === 'project' && !projectId && <UIAlert variant="warning" message={t('plugins.install.selectProjectBefore', undefined, 'Select a project before installing.')} showIcon />}
          {!canManagePackage(auth, request.kind) && <UIAlert variant="warning" message={request.kind === 'adapter' ? t('plugins.install.platformWriteRequired', undefined, 'Platform write permission is required.') : t('plugins.install.pluginWriteRequired', undefined, 'Plugin write permission is required.')} showIcon />}
          {error && <UIAlert variant="error" message={error} showIcon />}
        </div>
      </>}
    </UIModal>
  );
}
