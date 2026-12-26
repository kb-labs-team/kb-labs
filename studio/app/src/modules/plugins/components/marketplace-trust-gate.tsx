/**
 * Calm, reassuring Trust required gate (`S-433.3`, `S-433.4`, `S-433.5`).
 *
 * Explains clearly why execution is paused for untrusted/drifted packages
 * (never a red crash screen), summarizes permissions compactly above the fold
 * with progressive disclosure, and exposes honest actions tied to real
 * lockfile artifacts (pinned SHA-256 vs. local live dev path).
 */

import { useMemo, useState } from 'react';
import { UIAlert, UIButton, UICopyButton, UITag, UITooltip, useUIMessage } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { ChevronDown, ChevronUp, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  grantPackageTrust,
  revokePackageTrust,
  type TrustTier,
} from '../api/trust-sources-client';
import styles from './marketplace-detail.module.css';

export interface MarketplaceTrustGateProps {
  id: string;
  kind: string;
  scope: 'platform' | 'project';
  projectId?: string;
  version: string;
  source: string;
  tier: TrustTier;
  driftReason?: 'digest' | 'version' | 'permissions' | 'source' | 'key';
  artifactSha256?: string;
  resolvedPath?: string;
  keyId?: string;
  permissions?: string[];
  rawPermissions?: unknown;
  containerIsolationAvailable?: boolean;
  isLinked?: boolean;
  isLocalTopology?: boolean;
  canManageTrust: boolean;
  onChanged?: (requiresReload: boolean) => void;
}

type PermissionBucketKey = 'files' | 'env' | 'network' | 'shell' | 'platform' | 'quotas' | 'other';

const BUCKET_ORDER: PermissionBucketKey[] = ['files', 'env', 'network', 'shell', 'platform', 'quotas', 'other'];

function classifyPermission(perm: string): PermissionBucketKey {
  if (perm.startsWith('fs.')) return 'files';
  if (perm.startsWith('env.')) return 'env';
  if (perm.startsWith('network.')) return 'network';
  if (perm.startsWith('shell.')) return 'shell';
  if (perm.startsWith('platform.')) return 'platform';
  if (perm.startsWith('quotas.')) return 'quotas';
  return 'other';
}

function formatShortSha(sha: string): string {
  return sha.length > 16 ? `sha256:${sha.slice(0, 12)}` : `sha256:${sha}`;
}

export function TrustTierBadge({ tier }: { tier: TrustTier }) {
  const { t } = useLocale();
  switch (tier) {
    case 'official':
      return <UITag color="blue">{t('plugins.trust.tierOfficial', undefined, 'Official')}</UITag>;
    case 'verified-org':
      return <UITag color="cyan">{t('plugins.trust.tierVerifiedOrg', undefined, 'Verified Org')}</UITag>;
    case 'community':
      return <UITag color="default">{t('plugins.trust.tierCommunity', undefined, 'Community')}</UITag>;
    case 'trusted-local':
      return <UITag color="green">{t('plugins.trust.tierTrustedLocal', undefined, 'Trusted (local)')}</UITag>;
    default:
      return <UITag color="orange">{t('plugins.trust.tierUntrusted', undefined, 'Untrusted')}</UITag>;
  }
}

export function MarketplaceTrustGate({
  id,
  kind,
  scope,
  projectId,
  version,
  source,
  tier,
  driftReason,
  artifactSha256,
  resolvedPath,
  keyId,
  permissions = [],
  rawPermissions,
  containerIsolationAvailable = false,
  isLinked = false,
  isLocalTopology = false,
  canManageTrust,
  onChanged,
}: MarketplaceTrustGateProps) {
  const { t } = useLocale();
  const [messageApi, contextHolder] = useUIMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadBanner, setReloadBanner] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const canPin = Boolean(artifactSha256 && /^[a-f0-9]{64}$/i.test(artifactSha256));
  const canDevPath = Boolean(isLocalTopology && isLinked && resolvedPath);

  const cliInfo = `kb marketplace info ${id}`;
  const cliGrant = `kb marketplace trust grant ${id}`;
  const cliGrantDevPath = `kb marketplace trust grant ${id} --dev-path`;
  const primaryCli = canDevPath && !canPin ? cliGrantDevPath : cliGrant;

  const { grouped, wildcards } = useMemo(() => {
    const map = new Map<PermissionBucketKey, string[]>();
    const wc: string[] = [];
    for (const perm of permissions) {
      const bucket = classifyPermission(perm);
      const list = map.get(bucket) ?? [];
      list.push(perm);
      map.set(bucket, list);
      if (perm.includes('*')) {
        wc.push(perm);
      }
    }
    const groups = BUCKET_ORDER
      .filter((key) => (map.get(key)?.length ?? 0) > 0)
      .map((key) => ({ key, items: map.get(key)! }));
    return { grouped: groups, wildcards: wc };
  }, [permissions]);

  const bucketLabel = (key: PermissionBucketKey): string => {
    switch (key) {
      case 'files': return t('plugins.trust.bucketFiles', undefined, 'Files');
      case 'env': return t('plugins.trust.bucketEnv', undefined, 'Environment');
      case 'network': return t('plugins.trust.bucketNetwork', undefined, 'Network');
      case 'shell': return t('plugins.trust.bucketShell', undefined, 'Shell');
      case 'platform': return t('plugins.trust.bucketPlatform', undefined, 'Platform');
      case 'quotas': return t('plugins.trust.bucketQuotas', undefined, 'Quotas');
      default: return t('plugins.trust.bucketOther', undefined, 'Other');
    }
  };

  const handleGrant = async (mode: 'pinned' | 'live-dev-path') => {
    setBusy(true);
    setError(null);
    try {
      await grantPackageTrust({
        id,
        kind,
        scope,
        ...(projectId ? { projectId } : {}),
        mode,
        version,
        ...(artifactSha256 ? { artifactSha256 } : {}),
        ...(resolvedPath ? { resolvedPath } : {}),
        source,
        ...(keyId ? { keyId } : {}),
        permissions: rawPermissions ?? permissions,
        isLinked,
      });
      messageApi.success(mode === 'live-dev-path'
        ? t('plugins.trust.devPathGrantedToast', { id }, 'Trusted live dev path for {id}')
        : t('plugins.trust.grantedToast', { id, version }, 'Trusted {id} v{version}'));
      setReloadBanner(false);
      onChanged?.(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('plugins.trust.actionError', undefined, 'Could not update trust state.'));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await revokePackageTrust({
        id,
        kind,
        scope,
        ...(projectId ? { projectId } : {}),
      });
      messageApi.success(t('plugins.trust.revokedToast', { id }, 'Revoked trust for {id}'));
      if (result.requiresReload) {
        setReloadBanner(true);
      }
      onChanged?.(result.requiresReload);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('plugins.trust.actionError', undefined, 'Could not update trust state.'));
    } finally {
      setBusy(false);
    }
  };

  if (tier === 'trusted-local') {
    return (
      <>
        {contextHolder}
        <section className={styles.trustGateCardTrusted} aria-label={t('plugins.trust.trustedSectionAria', undefined, 'Local trust approval')}>
          <div className={styles.trustHeader}>
            <div className={styles.trustTitleGroup}>
              <ShieldCheck size={16} aria-hidden />
              <strong>{t('plugins.trust.trustedLocalTitle', undefined, 'Explicitly trusted by admin')}</strong>
              <TrustTierBadge tier={tier} />
            </div>
            {canManageTrust && (
              <UIButton size="small" variant="default" loading={busy} onClick={() => { void handleRevoke(); }}>
                {t('plugins.trust.revokeTrust', undefined, 'Revoke trust')}
              </UIButton>
            )}
          </div>
          {error && <UIAlert variant="error" message={error} showIcon style={{ marginTop: 10 }} />}
          {reloadBanner && (
            <UIAlert
              variant="info"
              showIcon
              style={{ marginTop: 10 }}
              message={t('plugins.trust.reloadRequired', undefined, 'Trust revoked. Reload Studio to clear loaded plugin UI modules.')}
              action={(
                <UIButton size="small" onClick={() => window.location.reload()}>
                  {t('plugins.trust.reloadAction', undefined, 'Reload Studio')}
                </UIButton>
              )}
            />
          )}
        </section>
      </>
    );
  }

  if (tier !== 'untrusted') {
    return null;
  }

  const visibleWildcards = wildcards.slice(0, 4);
  const hiddenWildcards = Math.max(0, wildcards.length - visibleWildcards.length);

  return (
    <>
      {contextHolder}
      <section className={styles.trustGateCard} aria-label={t('plugins.trust.gateAria', undefined, 'Trust required')}>
        <div className={styles.trustHeader}>
          <div className={styles.trustTitleGroup}>
            <ShieldAlert size={16} aria-hidden />
            <h3 className={styles.trustTitle}>
              {driftReason
                ? t('plugins.trust.reviewRequiredTitle', undefined, 'Review required')
                : t('plugins.trust.trustRequiredTitle', undefined, 'Trust required')}
            </h3>
            <TrustTierBadge tier={tier} />
          </div>
        </div>

        <p className={styles.trustDesc}>
          {driftReason
            ? t('plugins.trust.driftDesc', { reason: driftReason }, 'This package changed since it was approved ({reason}). Execution and Studio UI are paused until you review and trust the new artifact.')
            : t('plugins.trust.untrustedDesc', undefined, 'This package was installed outside a verified registry signature. Execution and Studio UI are paused to keep your workspace safe.')}
        </p>

        <div className={styles.trustMetaBar}>
          <span className={styles.trustMetaItem}>
            <span className={styles.trustMetaLabel}>{t('plugins.trust.sourceLabel', undefined, 'Source')}</span>
            <code>{resolvedPath ?? source}</code>
          </span>
          {artifactSha256 && (
            <span className={styles.trustMetaItem}>
              <span className={styles.trustMetaLabel}>SHA-256</span>
              <UITooltip title={artifactSha256}>
                <code>{formatShortSha(artifactSha256)}</code>
              </UITooltip>
              <UICopyButton value={artifactSha256} size="small" aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy SHA-256')} />
            </span>
          )}
          <span className={styles.trustMetaItem}>
            <span className={styles.trustMetaLabel}>{t('plugins.trust.isolationLabel', undefined, 'Isolation')}</span>
            <span>
              {containerIsolationAvailable
                ? t('plugins.trust.isolationAvailable', undefined, 'Container active')
                : t('plugins.trust.isolationUnavailable', undefined, 'Unavailable — fails closed')}
            </span>
          </span>
        </div>

        {permissions.length > 0 && (
          <div className={styles.trustPermSummary}>
            <div className={styles.trustPermHeader}>
              <div className={styles.trustPermBuckets}>
                <strong className={styles.trustPermTitle}>
                  {t('plugins.trust.permissionsCount', { count: permissions.length }, 'Permissions ({count})')}:
                </strong>
                {grouped.map((group) => (
                  <span key={group.key} className={styles.trustBucketChip}>
                    {bucketLabel(group.key)} <span className={styles.trustBucketCount}>{group.items.length}</span>
                  </span>
                ))}
              </div>
              <UIButton
                variant="text"
                size="small"
                onClick={() => setExpanded((prev) => !prev)}
                icon={expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
              >
                {expanded
                  ? t('plugins.trust.hidePermissions', undefined, 'Hide permissions')
                  : t('plugins.trust.reviewAllPermissions', { count: permissions.length }, 'Review all {count}')}
              </UIButton>
            </div>

            {wildcards.length > 0 && (
              <div className={styles.trustWildcardRow} role="note">
                <span className={styles.trustWildcardLabel}>
                  {t('plugins.trust.wildcardBadge', { count: wildcards.length }, 'Wildcards ({count}):')}
                </span>
                {visibleWildcards.map((perm) => (
                  <code key={perm} className={styles.trustWildcardChip}>{perm}</code>
                ))}
                {hiddenWildcards > 0 && (
                  <span className={styles.trustWildcardMore}>
                    {t('plugins.trust.moreCount', { count: hiddenWildcards }, '+{count} more')}
                  </span>
                )}
              </div>
            )}

            {expanded && (
              <div className={styles.trustPermScroll}>
                <dl className={styles.trustPermList}>
                  {grouped.map((group) => (
                    <div key={group.key} className={styles.trustPermGroup}>
                      <dt>{bucketLabel(group.key)} ({group.items.length})</dt>
                      <dd>
                        {group.items.map((perm) => (
                          <code key={perm} className={styles.trustPermChip}>{perm}</code>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        )}

        {error && <UIAlert variant="error" message={error} showIcon />}

        {canManageTrust ? (
          <div className={styles.trustActions}>
            {canPin && (
              <UIButton variant="primary" size="small" loading={busy} onClick={() => { void handleGrant('pinned'); }}>
                {t('plugins.trust.trustThisVersion', undefined, 'Trust this version')}
              </UIButton>
            )}
            {canDevPath && (
              <UIButton variant={canPin ? 'default' : 'primary'} size="small" loading={busy} onClick={() => { void handleGrant('live-dev-path'); }}>
                {t('plugins.trust.trustLiveDevPath', undefined, 'Trust live dev path')}
              </UIButton>
            )}
            <div className={styles.trustCliBox}>
              <UITooltip title={primaryCli}>
                <code className={styles.cliCode}>{primaryCli}</code>
              </UITooltip>
              <UICopyButton value={primaryCli} size="small" aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command')} />
            </div>
          </div>
        ) : (
          <div className={styles.trustActions}>
            <span className={styles.trustDesc} style={{ margin: 0 }}>
              {t('plugins.trust.adminGuidance', undefined, 'Ask a Platform Admin with marketplace:trust permission to approve this package, or inspect it with the CLI:')}
            </span>
            <div className={styles.trustCliBox}>
              <UITooltip title={cliInfo}>
                <code className={styles.cliCode}>{cliInfo}</code>
              </UITooltip>
              <UICopyButton value={cliInfo} size="small" aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command')} />
            </div>
          </div>
        )}
      </section>
    </>
  );
}
