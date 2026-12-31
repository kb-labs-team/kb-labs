import { useEffect, useMemo, useRef, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UICopyButton,
  UISkeletonList,
  UITag,
  UITooltip,
  useUIMessage,
} from '@kb-labs/studio-ui-kit';
import {
  KBError,
  type MarketplacePackageChannelPointer,
  type MarketplaceRegistryVersion,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { getCsrfHeaders } from '@/auth/http-client';
import { compareSemver } from '../model/marketplace-catalog';
import { formatShortIntegrity } from './marketplace-package-row';
import { PermissionDiffGate } from './permission-diff-gate';
import styles from './package-versions-tab.module.css';

export type VersionActionKind = 'install' | 'update' | 'downgrade' | 'replace-link';

export interface PackageVersionsTabProps {
  packageId: string;
  packageName: string;
  kind: 'plugin' | 'adapter';
  scope: 'project' | 'platform';
  projectId?: string | null;
  installedVersion?: string;
  installedSource?: string;
  installedPinRevision?: string;
  isLocalLink?: boolean;
  stableVersion?: string;
  channels?: Record<string, MarketplacePackageChannelPointer>;
  deprecated?: boolean;
  deprecateMessage?: string;
  trust?: string;
  trustedInstallAvailable?: boolean;
  inventoryReady?: boolean;
  canMutate: boolean;
  versions: MarketplaceRegistryVersion[];
  historyStatus?: 'loading' | 'ready' | 'error' | 'unavailable';
  historyError?: string;
  permissionDiffUnavailable?: boolean;
  onRefresh?: () => Promise<void> | void;
  onMutationSuccess?: () => void;
}

interface PlanState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  permissionsFingerprint?: string;
  targetDigest?: string;
  requiresApproval?: boolean;
  currentPermissions?: string[];
  nextPermissions?: string[];
  error?: string;
}

function formatByteSize(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveVersionAction(
  targetVersion: string,
  installedVersion: string | undefined,
  isLocalLink: boolean,
): VersionActionKind | 'installed' {
  if (isLocalLink) {
    return 'replace-link';
  }
  if (!installedVersion) {
    return 'install';
  }
  if (targetVersion === installedVersion) {
    return 'installed';
  }
  const cmp = compareSemver(targetVersion, installedVersion);
  if (cmp === null) {
    return 'install';
  }
  return cmp > 0 ? 'update' : 'downgrade';
}

function sortVersionsNonMutating(versions: readonly MarketplaceRegistryVersion[]): MarketplaceRegistryVersion[] {
  return [...versions].sort((a, b) => {
    const cmp = compareSemver(b.version, a.version);
    if (cmp !== null && cmp !== 0) {
      return cmp;
    }
    return b.publishedAt.localeCompare(a.publishedAt);
  });
}

function isPermissionApprovalError(code: string | undefined, message: string): boolean {
  return code === 'KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED' || /permission.*approval.*required/i.test(message);
}

function isConcurrencyConflictError(status: number | undefined, code: string | undefined, message: string): boolean {
  if (isPermissionApprovalError(code, message)) {
    return false;
  }
  if (code === 'KB_CONFLICT' || code === 'KB_MARKETPLACE_MUTATION_BUSY') {
    return true;
  }
  return status === 409;
}

function localizeSource(source: string | undefined, t: ReturnType<typeof useLocale>['t']): string | null {
  if (!source) { return null; }
  switch (source.trim().toLowerCase()) {
    case 'registry': return t('plugins.source.registry', undefined, 'Registry');
    case 'marketplace': return t('plugins.source.marketplace', undefined, 'Marketplace');
    case 'local': return t('plugins.source.local', undefined, 'Local');
    case 'workspace': return t('plugins.source.workspace', undefined, 'Workspace');
    case 'npm': return t('plugins.source.npm', undefined, 'npm');
    case 'direct': return t('plugins.source.direct', undefined, 'direct');
    default: return source;
  }
}

export function PackageVersionsTab({
  packageId,
  packageName,
  kind,
  scope,
  projectId,
  installedVersion,
  installedSource,
  installedPinRevision,
  isLocalLink = false,
  stableVersion,
  channels,
  deprecated = false,
  deprecateMessage,
  trust,
  trustedInstallAvailable = false,
  inventoryReady = true,
  canMutate,
  versions,
  historyStatus = 'ready',
  historyError,
  permissionDiffUnavailable = false,
  onRefresh,
  onMutationSuccess,
}: PackageVersionsTabProps) {
  const { locale, t } = useLocale();
  const [messageApi, contextHolder] = useUIMessage();
  const [confirmTarget, setConfirmTarget] = useState<{
    version: MarketplaceRegistryVersion;
    action: VersionActionKind;
    expectedCurrentVersion?: string;
    expectedPinRevision?: string;
  } | null>(null);
  const [planState, setPlanState] = useState<PlanState>({ status: 'idle' });
  const [planNonce, setPlanNonce] = useState(0);
  const [diffApproved, setDiffApproved] = useState(false);
  const [pendingVersion, setPendingVersion] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);

  const sortedVersions = useMemo(() => sortVersionsNonMutating(versions), [versions]);
  const channelEntries = useMemo(
    () => (channels ? Object.entries(channels).filter(([, ptr]) => Boolean(ptr?.version)) : []),
    [channels],
  );
  const isOfficialPackage = packageId.startsWith('@kb-labs/');
  const hasInvalidSignature = useMemo(
    () => sortedVersions.some((v) => v.signatureStatus === 'invalid'),
    [sortedVersions],
  );
  const hasUnsignedOfficial = useMemo(
    () => isOfficialPackage && sortedVersions.some((v) => v.signatureStatus !== 'verified'),
    [isOfficialPackage, sortedVersions],
  );
  const isUnsignedThirdParty = !isOfficialPackage && (trust === 'untrusted' || sortedVersions.some((v) => v.signatureStatus === 'unsigned'));

  // Only project-scoped plugins support transactional Registry version actions right now.
  // Platform plugin installs and adapter downgrade/replace-link stay read-only until dedicated APIs exist.
  const mutationsSupportedForTarget = kind === 'plugin' && scope === 'project' && Boolean(projectId);
  const effectiveCanMutate = canMutate && mutationsSupportedForTarget;
  const canRunMutations = effectiveCanMutate && trustedInstallAvailable === true && inventoryReady === true;

  // Authoritative permission-diff plan preflight whenever the confirmation dialog opens.
  useEffect(() => {
    if (!confirmTarget || !mutationsSupportedForTarget || !projectId) {
      setPlanState({ status: 'idle' });
      setDiffApproved(false);
      return;
    }
    const controller = new AbortController();
    setPlanState({ status: 'loading' });
    setDiffApproved(false);
    void fetch('/api/v1/plugins/plan', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
      signal: controller.signal,
      body: JSON.stringify({
        canonicalId: packageId,
        kind: 'plugin',
        scope: 'project',
        projectId,
        source: 'registry',
        targetVersion: confirmTarget.version.version,
        ...(confirmTarget.version.integrity ? { targetDigest: confirmTarget.version.integrity } : {}),
      }),
    }).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: { message?: string } };
        throw new Error(body?.error?.message ?? `Permission plan failed (${res.status})`);
      }
      const body = await res.json() as { data?: Partial<PlanState> };
      const data = body.data ?? {};
      if (!controller.signal.aborted) {
        setPlanState({
          status: 'ready',
          permissionsFingerprint: data.permissionsFingerprint,
          targetDigest: data.targetDigest,
          requiresApproval: Boolean(data.requiresApproval),
          currentPermissions: Array.isArray(data.currentPermissions) ? data.currentPermissions : [],
          nextPermissions: Array.isArray(data.nextPermissions) ? data.nextPermissions : [],
        });
      }
    }).catch((err: unknown) => {
      if (controller.signal.aborted) { return; }
      setPlanState({
        status: 'error',
        error: err instanceof Error ? err.message : t('plugins.trust.permissionDiffUnavailable', undefined, 'Permission diff unavailable'),
      });
    });
    return () => controller.abort();
  }, [confirmTarget, mutationsSupportedForTarget, packageId, projectId, planNonce, t]);

  const formatDate = (iso: string): string => {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
      return iso;
    }
    return new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(parsed);
  };

  const actionLabel = (action: VersionActionKind): string => {
    switch (action) {
      case 'replace-link':
        return t('plugins.versions.actionReplaceLink', undefined, 'Replace local link');
      case 'downgrade':
        return t('plugins.versions.actionDowngrade', undefined, 'Downgrade');
      case 'update':
        return t('plugins.versions.actionUpdate', undefined, 'Update');
      default:
        return t('plugins.common.install', undefined, 'Install');
    }
  };

  const executeMutation = async () => {
    if (!confirmTarget || pendingRef.current || !projectId || !canRunMutations) {
      return;
    }
    const { version, action } = confirmTarget;
    const isBlockedOfficialUnsigned = isOfficialPackage && version.signatureStatus !== 'verified';
    if (version.yanked || version.signatureStatus === 'invalid' || isBlockedOfficialUnsigned) {
      setConfirmTarget(null);
      return;
    }
    if (planState.status !== 'ready') {
      return;
    }
    if (planState.requiresApproval && !diffApproved) {
      return;
    }
    pendingRef.current = true;
    setPendingVersion(version.version);
    setConflictMessage(null);
    setMutationError(null);
    try {
      const spec = `${packageId}@${version.version}`;
      const payload: Record<string, unknown> = {
        projectId,
        spec,
        ...(action === 'downgrade' ? { allowDowngrade: true } : {}),
        ...(action === 'replace-link' ? { replaceLink: true } : {}),
        // Use the concurrency snapshot captured when confirmation opened (never live-polled props).
        ...(action !== 'replace-link' && confirmTarget.expectedCurrentVersion !== undefined
          ? { expectedCurrentVersion: confirmTarget.expectedCurrentVersion }
          : {}),
        ...(confirmTarget.expectedPinRevision !== undefined
          ? { expectedPinRevision: confirmTarget.expectedPinRevision }
          : {}),
      };
      if (planState.status === 'ready' && planState.requiresApproval && diffApproved && planState.permissionsFingerprint) {
        payload.currentPermissions = planState.currentPermissions ?? [];
        payload.nextPermissions = planState.nextPermissions ?? [];
        payload.permissionApproval = {
          approved: true,
          permissionsFingerprint: planState.permissionsFingerprint,
          ...(planState.targetDigest ? { targetDigest: planState.targetDigest } : {}),
          canonicalId: packageId,
          scope: 'project',
          projectId,
        };
      }
      const res = await fetch('/api/v1/plugins/install-from-registry', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as {
          error?: { code?: string; message?: string; hint?: string };
          code?: string;
          message?: string;
        };
        const code = errBody?.error?.code ?? errBody?.code;
        const msg = errBody?.error?.message ?? errBody?.message ?? t('plugins.install.failed', undefined, 'Package installation failed.');
        throw new KBError(code ?? 'KB_MARKETPLACE_INSTALL_FAILED', msg, res.status);
      }
      messageApi.success(
        action === 'replace-link'
          ? t('plugins.versions.replacedLinkToast', { name: packageName, version: version.version }, 'Replaced local link for {name} with v{version}')
          : action === 'downgrade'
            ? t('plugins.versions.downgradedToast', { name: packageName, version: version.version }, 'Downgraded {name} to v{version}')
            : t('plugins.versions.installedToast', { name: packageName, version: version.version }, 'Installed {name} v{version}'),
      );
      setConfirmTarget(null);
      onMutationSuccess?.();
    } catch (err) {
      const code = err instanceof KBError ? err.code : undefined;
      const status = err instanceof KBError ? err.status : (typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status?: unknown }).status) : undefined);
      const message = err instanceof Error ? err.message : t('plugins.install.failed', undefined, 'Package installation failed.');
      setConfirmTarget(null);
      if (isPermissionApprovalError(code, message)) {
        setMutationError(
          t(
            'plugins.versions.permissionApprovalRequiredError',
            { detail: message },
            'Explicit permission approval is required for this version. Review the updated permissions before retrying. {detail}',
          ),
        );
      } else if (isConcurrencyConflictError(status, code, message)) {
        setConflictMessage(
          t(
            'plugins.versions.conflictMessage',
            { detail: message },
            'The installed package changed since this view was loaded (409 Conflict). Refresh to load the latest version state before retrying. {detail}',
          ),
        );
      } else {
        setMutationError(message);
      }
    } finally {
      pendingRef.current = false;
      setPendingVersion(null);
    }
  };

  const localizedSource = localizeSource(installedSource, t);
  const confirmDisabled = planState.status !== 'ready'
    || (Boolean(planState.requiresApproval) && !diffApproved)
    || !canRunMutations;
  const showPermissionDiffUnavailableInDialog = permissionDiffUnavailable || planState.status === 'error';

  return (
    <div className={styles.container} data-testid="package-versions-tab">
      {contextHolder}

      <div className={styles.summaryStrip} role="region" aria-label={t('plugins.versions.summaryAria', undefined, 'Version summary')}>
        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>{t('plugins.versions.installedLabel', undefined, 'Installed')}</span>
          <span className={styles.summaryValue} data-testid="versions-installed-version">
            {installedVersion
              ? `v${installedVersion}${isLocalLink ? ` (${t('plugins.source.local', undefined, 'Local')})` : localizedSource ? ` · ${localizedSource}` : ''}`
              : t('plugins.versions.notInstalled', undefined, 'Not installed')}
          </span>
        </div>

        <div className={styles.summaryItem}>
          <span className={styles.summaryLabel}>{t('plugins.versions.stableLabel', undefined, 'Stable channel')}</span>
          <span className={styles.summaryValue} data-testid="versions-stable-version">
            {stableVersion
              ? `v${stableVersion}`
              : t('plugins.versions.noStable', undefined, 'None')}
          </span>
        </div>

        {channelEntries.length > 0 && (
          <div className={styles.summaryItem}>
            <span className={styles.summaryLabel}>{t('plugins.versions.channelsLabel', undefined, 'Channels')}</span>
            <div className={styles.channelPills}>
              {channelEntries.map(([channel, pointer]) => (
                <UITag key={channel} variant={channel === 'stable' ? 'info' : 'neutral'}>
                  {`${channel}: v${pointer.version}`}
                </UITag>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className={styles.alertStack}>
        {deprecated && (
          <UIAlert
            variant="warning"
            showIcon
            message={t('plugins.versions.deprecatedPackageTitle', undefined, 'Package deprecated')}
            description={deprecateMessage || t('plugins.versions.deprecatedPackageDesc', undefined, 'This package has been marked as deprecated by its publisher.')}
          />
        )}

        {hasInvalidSignature && (
          <UIAlert
            variant="error"
            showIcon
            message={t('plugins.trust.invalidSignatureTitle', undefined, 'Invalid signature detected')}
            description={t('plugins.trust.invalidSignatureDesc', undefined, 'One or more releases carry an invalid signature and cannot be installed (fail-closed).')}
          />
        )}

        {hasUnsignedOfficial && !hasInvalidSignature && (
          <UIAlert
            variant="error"
            showIcon
            message={t('plugins.versions.unsignedOfficialTitle', undefined, 'Unsigned official release blocked')}
            description={t('plugins.versions.unsignedOfficialDesc', undefined, 'Official @kb-labs/* packages require a valid Ed25519 signature and cannot be installed unsigned.')}
          />
        )}

        {isUnsignedThirdParty && !hasInvalidSignature && (
          <UIAlert
            variant="warning"
            showIcon
            message={t('plugins.versions.unsignedNoticeTitle', undefined, 'Untrusted third-party releases')}
            description={t('plugins.versions.unsignedNoticeDesc', undefined, 'Unsigned third-party packages install with SHA integrity verification in Untrusted status. Studio UI stays withheld until you explicitly grant Trust this version.')}
          />
        )}

        {permissionDiffUnavailable && (
          <UIAlert
            variant="info"
            showIcon
            message={t('plugins.trust.permissionDiffUnavailable', undefined, 'Permission diff unavailable')}
            description={t('plugins.trust.permissionDiffUnavailableDesc', undefined, 'Permission metadata for the target release could not be compared with the installed version. Review permissions carefully before approving.')}
          />
        )}

        {!effectiveCanMutate && (
          <UIAlert
            variant="info"
            showIcon
            message={t('plugins.versions.readOnlyNotice', undefined, 'Read-only version history')}
            description={!canMutate
              ? t('plugins.versions.readOnlyDesc', undefined, 'You have read access to version history. Write permission is required to install, update, downgrade, or replace links.')
              : t('plugins.versions.scopeReadOnlyDesc', undefined, 'Version switching from this tab is currently available for project-scoped plugins. Use the CLI for platform or adapter version changes.')}
          />
        )}

        {effectiveCanMutate && !trustedInstallAvailable && (
          <UIAlert
            variant="warning"
            showIcon
            message={t('plugins.detail.installUnavailable', undefined, 'Installation unavailable')}
            description={t('plugins.detail.trustedRegistryRequired', undefined, 'A trusted Registry URL and signing key are required.')}
          />
        )}

        {conflictMessage && (
          <UIAlert
            variant="warning"
            showIcon
            data-testid="versions-conflict-alert"
            message={t('plugins.versions.conflictTitle', undefined, 'Version state changed')}
            description={conflictMessage}
            action={onRefresh ? (
              <UIButton size="small" onClick={() => { setConflictMessage(null); void onRefresh(); }}>
                {t('plugins.versions.refreshState', undefined, 'Refresh')}
              </UIButton>
            ) : undefined}
          />
        )}

        {mutationError && (
          <UIAlert
            variant="error"
            showIcon
            message={mutationError}
          />
        )}
      </div>

      <h3 className={styles.sectionHeading}>
        {t('plugins.detail.publishedVersions', undefined, 'Published versions')}
      </h3>

      {historyStatus === 'loading' ? (
        <UISkeletonList rows={3} label={t('plugins.versions.loadingHistory', undefined, 'Loading version history…')} />
      ) : historyStatus === 'error' ? (
        <UIAlert
          variant="error"
          showIcon
          message={t('plugins.versions.historyLoadError', undefined, 'Could not load version history')}
          description={historyError || t('plugins.detail.tryLoadingAgain', undefined, 'Try loading the inventory again.')}
          action={onRefresh ? (
            <UIButton size="small" onClick={() => { void onRefresh(); }}>
              {t('plugins.common.retry', undefined, 'Retry')}
            </UIButton>
          ) : undefined}
        />
      ) : historyStatus === 'unavailable' ? (
        <p className={styles.emptyText}>
          {t('plugins.versions.historyUnavailable', undefined, 'Version history is unavailable for this package in the configured Registry.')}
        </p>
      ) : sortedVersions.length === 0 ? (
        <p className={styles.emptyText}>
          {t('plugins.detail.noVersionHistory', undefined, 'No version history supplied.')}
        </p>
      ) : (
        <ul className={styles.list}>
          {sortedVersions.map((item) => {
            const isInstalled = Boolean(installedVersion && item.version === installedVersion && !isLocalLink);
            const isStable = Boolean(stableVersion && item.version === stableVersion);
            const isYanked = Boolean(item.yanked);
            const isDeprecated = Boolean(item.deprecated);
            const isInvalidSig = item.signatureStatus === 'invalid';
            const isVerifiedSig = item.signatureStatus === 'verified';
            const isUnsignedSig = item.signatureStatus === 'unsigned';
            const isBlockedOfficialUnsigned = isOfficialPackage && !isVerifiedSig;
            const statusVariant = isYanked ? 'error' : isDeprecated ? 'warning' : 'success';
            const statusLabel = isYanked
              ? t('plugins.versions.statusYanked', undefined, 'Yanked')
              : isDeprecated
                ? t('plugins.versions.statusDeprecated', undefined, 'Deprecated')
                : t('plugins.versions.statusActive', undefined, 'Active');
            const channelLabel = item.channel ?? 'stable';
            const digest = formatShortIntegrity(item.integrity);
            const sizeLabel = formatByteSize(item.sizeBytes);
            const action = resolveVersionAction(item.version, installedVersion, isLocalLink);
            const canActOnRow = canRunMutations && action !== 'installed' && !isYanked && !isInvalidSig && !isBlockedOfficialUnsigned;
            const actionBlockedReason = isYanked
              ? t('plugins.versions.yankedBlocked', undefined, 'Yanked versions cannot be installed or used to replace a link.')
              : isInvalidSig
                ? t('plugins.trust.invalidSignatureBlocked', undefined, 'Invalid signature — installation blocked.')
                : isBlockedOfficialUnsigned
                  ? t('plugins.versions.unsignedOfficialDesc', undefined, 'Official @kb-labs/* packages require a valid Ed25519 signature and cannot be installed unsigned.')
                  : undefined;

            return (
              <li
                key={item.version}
                className={styles.row}
                data-testid={`version-row-${item.version}`}
              >
                <div className={styles.rowTop}>
                  <div className={styles.rowIdentity}>
                    <span className={styles.versionNum}>{`v${item.version}`}</span>
                    <div className={styles.badges}>
                      <UITag variant={channelLabel === 'stable' ? 'info' : 'neutral'}>{channelLabel}</UITag>
                      <UITag variant={statusVariant}>{statusLabel}</UITag>
                      {isStable && (
                        <UITag variant="info">{t('plugins.versions.badgeStable', undefined, 'Stable')}</UITag>
                      )}
                      {isInstalled && (
                        <UITag variant="success">{t('plugins.versions.badgeInstalled', undefined, 'Installed')}</UITag>
                      )}
                      {isOfficialPackage && (
                        <UITag variant="info">{t('plugins.trust.tierOfficial', undefined, 'Official')}</UITag>
                      )}
                      {isVerifiedSig && !isOfficialPackage && (
                        <UITag variant="info">{t('plugins.versions.badgeSigned', undefined, 'Signed')}</UITag>
                      )}
                      {isUnsignedSig && (
                        <UITag variant="warning">{t('plugins.trust.tierUntrusted', undefined, 'Untrusted')}</UITag>
                      )}
                      {isInvalidSig && (
                        <UITag variant="error">{t('plugins.trust.badgeInvalidSignature', undefined, 'Invalid signature')}</UITag>
                      )}
                    </div>
                  </div>

                  {effectiveCanMutate && (
                    <div className={styles.rowActions}>
                      {isYanked ? (
                        <UITooltip title={actionBlockedReason}>
                          <UIButton size="small" disabled>
                            {t('plugins.versions.yankedButton', undefined, 'Yanked')}
                          </UIButton>
                        </UITooltip>
                      ) : isInvalidSig ? (
                        <UITooltip title={actionBlockedReason}>
                          <UIButton size="small" disabled>
                            {t('plugins.trust.badgeInvalidSignature', undefined, 'Invalid signature')}
                          </UIButton>
                        </UITooltip>
                      ) : isBlockedOfficialUnsigned ? (
                        <UITooltip title={actionBlockedReason}>
                          <UIButton size="small" disabled>
                            {t('plugins.versions.unsignedBlockedButton', undefined, 'Signature required')}
                          </UIButton>
                        </UITooltip>
                      ) : action === 'installed' ? (
                        <UIButton size="small" disabled>
                          {t('plugins.versions.badgeInstalled', undefined, 'Installed')}
                        </UIButton>
                      ) : (
                        <UIButton
                          size="small"
                          variant={action === 'update' && isStable ? 'primary' : 'default'}
                          disabled={!canActOnRow || Boolean(pendingVersion)}
                          loading={pendingVersion === item.version}
                          onClick={() => setConfirmTarget({
                            version: item,
                            action,
                            ...(installedVersion !== undefined ? { expectedCurrentVersion: installedVersion } : {}),
                            expectedPinRevision: installedPinRevision ?? (!installedVersion && !isLocalLink ? 'absent' : undefined),
                          })}
                        >
                          {actionLabel(action)}
                        </UIButton>
                      )}
                    </div>
                  )}
                </div>

                <div className={styles.metaRow}>
                  <span className={styles.metaItem}>{formatDate(item.publishedAt)}</span>
                  {sizeLabel && <span className={styles.metaItem}>{sizeLabel}</span>}
                  {digest && (
                    <span className={styles.metaItem}>
                      <UITooltip title={item.integrity}>
                        <code className={styles.sriCode}>{digest}</code>
                      </UITooltip>
                      <UICopyButton
                        value={item.integrity}
                        size="small"
                        aria-label={t('plugins.versions.copySriAria', { version: item.version }, 'Copy SRI integrity for v{version}')}
                      />
                    </span>
                  )}
                </div>

                {isYanked && item.yankReason && (
                  <p className={styles.reasonText}>
                    {t('plugins.versions.yankReasonPrefix', { reason: item.yankReason }, 'Yank reason: {reason}')}
                  </p>
                )}

                {isDeprecated && item.deprecateMessage && (
                  <p className={styles.reasonText}>
                    {t('plugins.versions.deprecateReasonPrefix', { reason: item.deprecateMessage }, 'Deprecated: {reason}')}
                  </p>
                )}

                {item.releaseNotes && (
                  <p className={styles.notes}>{item.releaseNotes}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <UIConfirmModal
        open={Boolean(confirmTarget)}
        title={confirmTarget
          ? t(
              'plugins.versions.confirmTitle',
              { action: actionLabel(confirmTarget.action), name: packageName, version: confirmTarget.version.version },
              '{action}: {name} v{version}',
            )
          : ''}
        description={confirmTarget ? (
          <div className={styles.confirmBody}>
            <p className={styles.confirmLine}>
              {confirmTarget.action === 'replace-link'
                ? t(
                    'plugins.versions.confirmReplaceLink',
                    { version: confirmTarget.version.version },
                    'Replace the active local link atomically with Registry version v{version}. Local source files will remain untouched.',
                  )
                : confirmTarget.action === 'downgrade'
                  ? t(
                      'plugins.versions.confirmDowngrade',
                      { current: installedVersion ?? '', target: confirmTarget.version.version },
                      'Downgrade from v{current} to v{target}.',
                    )
                  : t(
                      'plugins.versions.confirmInstall',
                      { version: confirmTarget.version.version },
                      'Install Registry version v{version} into the current scope.',
                    )}
            </p>
            {planState.status === 'loading' && (
              <UISkeletonList rows={2} label={t('plugins.versions.loadingPermissions', undefined, 'Checking permissions…')} />
            )}
            {planState.status === 'error' && (
              <UIAlert
                variant="error"
                showIcon
                message={planState.error || t('plugins.trust.permissionDiffUnavailable', undefined, 'Permission diff unavailable')}
                action={(
                  <UIButton size="small" onClick={() => setPlanNonce((n) => n + 1)}>
                    {t('plugins.common.retry', undefined, 'Retry')}
                  </UIButton>
                )}
              />
            )}
            {planState.status === 'ready' && planState.requiresApproval && (
              <PermissionDiffGate
                previousPermissions={planState.currentPermissions ?? []}
                nextPermissions={planState.nextPermissions ?? []}
                approved={diffApproved}
                onApprovalChange={setDiffApproved}
              />
            )}
            {confirmTarget.version.signatureStatus === 'unsigned' && !isOfficialPackage && (
              <UIAlert
                variant="warning"
                showIcon
                message={t('plugins.versions.confirmUntrusted', undefined, 'This release is unsigned and will install as Untrusted until you grant Trust this version.')}
              />
            )}
            {showPermissionDiffUnavailableInDialog && (
              <UIAlert
                variant="info"
                showIcon
                message={t('plugins.trust.permissionDiffUnavailable', undefined, 'Permission diff unavailable')}
              />
            )}
            {confirmTarget.expectedPinRevision && (
              <span className={styles.confirmMeta}>
                {t('plugins.versions.pinRevisionLabel', { rev: confirmTarget.expectedPinRevision.slice(0, 12) }, 'Revision: {rev}')}
              </span>
            )}
          </div>
        ) : null}
        confirmLabel={confirmTarget ? actionLabel(confirmTarget.action) : t('plugins.common.confirm', undefined, 'Confirm')}
        cancelLabel={t('plugins.common.cancel', undefined, 'Cancel')}
        loading={Boolean(pendingVersion)}
        disabled={confirmDisabled}
        onCancel={() => {
          if (!pendingRef.current) {
            setConfirmTarget(null);
          }
        }}
        onConfirm={() => { void executeMutation(); }}
      />
    </div>
  );
}
