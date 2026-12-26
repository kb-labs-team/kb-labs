/**
 * Sources & Trust admin view (`S-434.1`, `S-433.4`).
 *
 * Clean, calm two-section layout:
 *  1. Configured registries in resolution priority order (with key status in
 *     a fixed right rail and actions inside a quiet `...` menu + confirm modal).
 *  2. Platform trust grants with clickable package links, sanitized paths,
 *     timestamps, and confirmation-guarded revocation.
 *
 * Adding a new registry opens a focused modal triggered from the page header.
 */

import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  UIAlert,
  UIButton,
  UIDropdown,
  UIIcon,
  UIInput,
  UIInputTextArea,
  UIModal,
  UISelect,
  UISkeleton,
  UITag,
  useUIMessage,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import { Building2, Package, ShieldCheck } from 'lucide-react';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import {
  addMarketplaceSource,
  fetchMarketplaceSources,
  fetchTrustStore,
  removeMarketplaceSource,
  revokePackageTrust,
  type MarketplaceSourceRecord,
  type MarketplaceTrustGrantRecord,
} from '../api/trust-sources-client';
import { packageDetailPath, packageDisplayName } from '../model/marketplace-catalog';
import { PackageMark } from './marketplace-package-row';
import styles from './marketplace.module.css';

const SOURCE_NAME_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below when clipboard API is denied in non-focused contexts.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function formatCompactPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return rawPath;
  if (normalized.startsWith('./')) return normalized;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

function formatGrantedDate(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

function SourceIcon({ source }: { source: MarketplaceSourceRecord }) {
  if (source.tier === 'official') {
    return (
      <span className={`${styles.mark} ${styles.tone4}`} aria-hidden>
        <ShieldCheck size={16} strokeWidth={1.7} />
      </span>
    );
  }
  if (source.tier === 'corporate') {
    return (
      <span className={`${styles.mark} ${styles.tone1}`} aria-hidden>
        <Building2 size={16} strokeWidth={1.7} />
      </span>
    );
  }
  return (
    <span className={`${styles.mark} ${styles.tone0}`} aria-hidden>
      <Package size={16} strokeWidth={1.7} />
    </span>
  );
}

function AddRegistrySourceModal({
  open,
  onClose,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const { t } = useLocale();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [signingPublicKey, setSigningPublicKey] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [tier, setTier] = useState<'official' | 'corporate' | 'community'>('corporate');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const resetAndClose = () => {
    setFormError(null);
    setName('');
    setUrl('');
    setSigningPublicKey('');
    setAuthToken('');
    setTier('corporate');
    onClose();
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const trimmedKey = signingPublicKey.trim();
    const trimmedToken = authToken.trim();

    if (!SOURCE_NAME_PATTERN.test(trimmedName)) {
      setFormError(t(
        'plugins.sources.invalidName',
        undefined,
        'Source name must start with a lowercase letter or digit and contain only lowercase letters, digits, hyphens, or underscores.',
      ));
      return;
    }
    if (!isValidHttpUrl(trimmedUrl)) {
      setFormError(t(
        'plugins.sources.invalidUrl',
        undefined,
        'Enter a valid http:// or https:// registry URL.',
      ));
      return;
    }
    if (!trimmedKey) {
      setFormError(t(
        'plugins.sources.invalidKey',
        undefined,
        'Enter the Ed25519 signing public key for this registry.',
      ));
      return;
    }

    setSubmitting(true);
    try {
      await addMarketplaceSource({
        name: trimmedName,
        url: trimmedUrl,
        signingPublicKey: trimmedKey,
        tier,
        ...(trimmedToken ? { authToken: trimmedToken } : {}),
      });
      onAdded();
      resetAndClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('plugins.sources.saveError', undefined, 'Could not save source.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <UIModal
      open={open}
      onCancel={resetAndClose}
      title={t('plugins.sources.addModalTitle', undefined, 'Add registry source')}
      width={520}
      footer={(
        <>
          <UIButton onClick={resetAndClose} disabled={submitting}>
            {t('plugins.common.cancel', undefined, 'Cancel')}
          </UIButton>
          <UIButton
            variant="primary"
            loading={submitting}
            disabled={!name.trim() || !url.trim() || !signingPublicKey.trim()}
            onClick={() => { void handleSubmit(); }}
          >
            {t('plugins.sources.addAction', undefined, 'Add registry source')}
          </UIButton>
        </>
      )}
    >
      <form className={styles.modalForm} onSubmit={(e) => { void handleSubmit(e); }} noValidate>
        {formError && <UIAlert variant="error" message={formError} showIcon />}

        <div className={styles.modalGridTwo}>
          <div className={styles.modalField}>
            <label htmlFor="source-name" className={styles.modalLabel}>
              {t('plugins.sources.nameLabel', undefined, 'Source name')}
            </label>
            <UIInput
              id="source-name"
              placeholder={t('plugins.sources.namePlaceholder', undefined, 'e.g. acme-corp')}
              value={name}
              onChange={(val) => { setName(val); if (formError) setFormError(null); }}
            />
          </div>

          <div className={styles.modalField}>
            <label htmlFor="source-tier" className={styles.modalLabel}>
              {t('plugins.sources.tierLabel', undefined, 'Trust tier')}
            </label>
            <UISelect
              id="source-tier"
              value={tier}
              onChange={(val) => setTier(val as 'official' | 'corporate' | 'community')}
              options={[
                { label: t('plugins.trust.tierVerifiedOrg', undefined, 'Verified Org'), value: 'corporate' },
                { label: t('plugins.trust.tierOfficial', undefined, 'Official'), value: 'official' },
                { label: t('plugins.trust.tierCommunity', undefined, 'Community'), value: 'community' },
              ]}
            />
          </div>
        </div>

        <div className={styles.modalField}>
          <label htmlFor="source-url" className={styles.modalLabel}>
            {t('plugins.sources.urlLabel', undefined, 'Registry URL')}
          </label>
          <UIInput
            id="source-url"
            placeholder={t('plugins.sources.urlPlaceholder', undefined, 'https://registry.example.com')}
            value={url}
            onChange={(val) => { setUrl(val); if (formError) setFormError(null); }}
          />
          <span className={styles.modalHint}>
            {t('plugins.sources.urlHint', undefined, 'HTTPS endpoint compatible with the KB Labs Registry protocol.')}
          </span>
        </div>

        <div className={styles.modalField}>
          <label htmlFor="source-key" className={styles.modalLabel}>
            {t('plugins.sources.keyLabel', undefined, 'Ed25519 signing public key')}
          </label>
          <UIInputTextArea
            id="source-key"
            placeholder={t('plugins.sources.keyPlaceholder', undefined, '-----BEGIN PUBLIC KEY----- ...')}
            value={signingPublicKey}
            autoSize={{ minRows: 3, maxRows: 6 }}
            style={{ fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, monospace)', fontSize: 12 }}
            onChange={(e) => { setSigningPublicKey(e.target.value); if (formError) setFormError(null); }}
          />
          <span className={styles.modalHint}>
            {t('plugins.sources.keyHint', undefined, 'Used to verify package signatures before installation. PEM or base64 format.')}
          </span>
        </div>

        <div className={styles.modalField}>
          <label htmlFor="source-token" className={styles.modalLabel}>
            {t('plugins.sources.tokenLabel', undefined, 'Auth token (optional)')}
          </label>
          <UIInput
            id="source-token"
            type="password"
            placeholder={t('plugins.sources.tokenPlaceholder', undefined, 'Leave blank for public registries')}
            value={authToken}
            onChange={(val) => setAuthToken(val)}
          />
          <span className={styles.modalHint}>
            {t('plugins.sources.tokenHint', undefined, 'Stored in platform config and never returned in API responses.')}
          </span>
        </div>
      </form>
    </UIModal>
  );
}

export function MarketplaceSourcesTrust({
  addModalOpen = false,
  onAddModalClose,
}: {
  addModalOpen?: boolean;
  onAddModalClose?: () => void;
} = {}) {
  const { locale, t } = useLocale();
  const navigate = useNavigate();
  const [messageApi, contextHolder] = useUIMessage();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const access = getStudioAccess(auth);
  const canManageSources = access.canViewPlatform;
  const canManageTrust = access.canManageMarketplaceTrust;

  const sourcesQuery = useQuery({
    queryKey: ['marketplace', 'sources'],
    queryFn: fetchMarketplaceSources,
    retry: false,
  });
  const trustQuery = useQuery({
    queryKey: ['marketplace', 'trust'],
    queryFn: fetchTrustStore,
    retry: false,
  });

  const [pendingRemoveSource, setPendingRemoveSource] = useState<MarketplaceSourceRecord | null>(null);
  const [removingSource, setRemovingSource] = useState(false);
  const [pendingRevokeGrant, setPendingRevokeGrant] = useState<MarketplaceTrustGrantRecord | null>(null);
  const [revokingGrant, setRevokingGrant] = useState(false);

  const handleCopy = (value: string, successLabel: string) => {
    void copyText(value).then((ok) => {
      if (ok) {
        messageApi.success(successLabel);
      } else {
        messageApi.error(t('plugins.detail.cliCopyError', undefined, 'Could not copy to clipboard.'));
      }
    });
  };

  const confirmRemoveSource = async () => {
    if (!pendingRemoveSource) return;
    setRemovingSource(true);
    try {
      await removeMarketplaceSource(pendingRemoveSource.name);
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'sources'] });
      messageApi.success(t('plugins.sources.removedToast', { name: pendingRemoveSource.name }, 'Removed source {name}.'));
      setPendingRemoveSource(null);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : t('plugins.sources.saveError', undefined, 'Could not remove source.'));
    } finally {
      setRemovingSource(false);
    }
  };

  const confirmRevokeGrant = async () => {
    if (!pendingRevokeGrant) return;
    setRevokingGrant(true);
    try {
      const result = await revokePackageTrust({
        id: pendingRevokeGrant.id,
        kind: pendingRevokeGrant.kind,
        scope: pendingRevokeGrant.scope,
        ...(pendingRevokeGrant.projectId ? { projectId: pendingRevokeGrant.projectId } : {}),
      });
      void queryClient.invalidateQueries({ queryKey: ['marketplace', 'trust'] });
      messageApi.success(result.requiresReload
        ? t('plugins.trust.reloadRequired', undefined, 'Trust revoked. Reload Studio to clear loaded plugin UI modules.')
        : t('plugins.trust.revokedToast', { id: pendingRevokeGrant.id }, 'Revoked trust for {id}'));
      setPendingRevokeGrant(null);
    } catch (err) {
      messageApi.error(err instanceof Error ? err.message : t('plugins.trust.actionError', undefined, 'Could not revoke trust.'));
    } finally {
      setRevokingGrant(false);
    }
  };

  const sources = sourcesQuery.data?.sources ?? [];
  const grants = trustQuery.data?.grants ?? [];
  const returnTo = '/marketplace?tab=sources';

  return (
    <>
      {contextHolder}

      <section className={styles.section}>
        <div className={styles.sectionHeaderBlock}>
          <div className={styles.sectionTitleGroup}>
            <h2>{t('plugins.sources.registryTitle', undefined, 'Configured registries')}</h2>
            {!sourcesQuery.isLoading && !sourcesQuery.isError && (
              <span className={styles.sectionCount}>{sources.length}</span>
            )}
          </div>
          <p className={styles.sectionSubtitle}>
            {t(
              'plugins.sources.registrySubtitle',
              undefined,
              'Packages are resolved from top to bottom. Signed registries are verified by Ed25519 key before falling back to npm.',
            )}
          </p>
        </div>

        {sourcesQuery.isLoading ? (
          <div className={styles.skeletonWrap}><UISkeleton active lines={2} /></div>
        ) : sourcesQuery.isError ? (
          <UIAlert
            variant="warning"
            showIcon
            message={t('plugins.sources.loadError', undefined, 'Could not load configured Marketplace sources.')}
          />
        ) : sources.length === 0 ? (
          <div className={styles.emptyPanel}>
            <p className={styles.emptyPanelText}>
              {t('plugins.sources.empty', undefined, 'No named registries configured yet.')}
            </p>
          </div>
        ) : (
          <div className={styles.rows}>
            {sources.map((src, index) => {
              const menuItems = [
                {
                  key: 'copy-url',
                  label: t('plugins.sources.copyUrl', undefined, 'Copy URL'),
                  onClick: () => handleCopy(src.url, t('plugins.detail.cliCopied', undefined, 'Copied')),
                },
                ...(src.keyFingerprint
                  ? [{
                      key: 'copy-key',
                      label: t('plugins.sources.copyKeyFingerprint', undefined, 'Copy key fingerprint'),
                      onClick: () => handleCopy(src.keyFingerprint!, t('plugins.detail.cliCopied', undefined, 'Copied')),
                    }]
                  : []),
                ...(canManageSources
                  ? [{
                      key: 'remove',
                      label: t('plugins.sources.removeSource', undefined, 'Remove source'),
                      danger: true,
                      onClick: () => setPendingRemoveSource(src),
                    }]
                  : []),
              ];

              return (
                <article key={src.name} className={styles.sourceRow}>
                  <SourceIcon source={src} />
                  <div className={styles.sourceRowMain}>
                    <div className={styles.sourceRowTitle}>
                      <strong>{src.name}</strong>
                      <span className={styles.sourceRowPriority}>#{index + 1}</span>
                      <UITag color={src.tier === 'official' ? 'blue' : src.tier === 'corporate' ? 'cyan' : 'default'}>
                        {src.tier === 'official'
                          ? t('plugins.trust.tierOfficial', undefined, 'Official')
                          : src.tier === 'corporate'
                            ? t('plugins.trust.tierVerifiedOrg', undefined, 'Verified Org')
                            : t('plugins.trust.tierCommunity', undefined, 'Community')}
                      </UITag>
                      {src.hasAuthToken && (
                        <UITag>{t('plugins.sources.tokenConfigured', undefined, 'Token set')}</UITag>
                      )}
                    </div>
                    <div className={styles.sourceRowMeta}>
                      <span className={styles.simpleRowUrl}>{src.url}</span>
                    </div>
                  </div>
                  <div className={styles.sourceRowRail}>
                    {src.keyFingerprint ? (
                      <>
                        <span className={styles.sourceRowRailPrimary}>
                          {t('plugins.sources.signedEd25519', undefined, 'Ed25519 signed')}
                        </span>
                        <UITooltip title={src.keyFingerprint}>
                          <code className={styles.sourceRowRailSecondary}>
                            {src.keyFingerprint.slice(0, 10)}…
                          </code>
                        </UITooltip>
                      </>
                    ) : (
                      <span className={styles.sourceRowRailSecondary}>
                        {t('plugins.sources.unsignedFallback', undefined, 'Unsigned fallback')}
                      </span>
                    )}
                  </div>
                  <div className={styles.sourceRowActions}>
                    <UIDropdown trigger={['click']} menu={{ items: menuItems }}>
                      <UIButton
                        variant="text"
                        aria-label={t('plugins.installed.moreActionsAria', { name: src.name }, 'More actions for {name}')}
                        icon={<UIIcon name="more-horizontal" />}
                      />
                    </UIDropdown>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHeaderBlock}>
          <div className={styles.sectionTitleGroup}>
            <h2>{t('plugins.sources.trustGrantsTitle', undefined, 'Platform trust grants')}</h2>
            {!trustQuery.isLoading && !trustQuery.isError && (
              <span className={styles.sectionCount}>{grants.length}</span>
            )}
          </div>
          <p className={styles.sectionSubtitle}>
            {t(
              'plugins.sources.trustGrantsSubtitle',
              undefined,
              'Explicit admin approvals for locally linked or unsigned packages. Stored outside project lockfiles and invalidated when artifacts or permissions change.',
            )}
          </p>
        </div>

        {trustQuery.isLoading ? (
          <div className={styles.skeletonWrap}><UISkeleton active lines={2} /></div>
        ) : trustQuery.isError ? (
          <UIAlert
            variant="warning"
            showIcon
            message={t('plugins.sources.trustLoadError', undefined, 'Could not load platform trust grants.')}
          />
        ) : grants.length === 0 ? (
          <div className={styles.emptyPanel}>
            <p className={styles.emptyPanelText}>
              {t('plugins.sources.trustEmpty', undefined, 'No explicit local trust grants active.')}
            </p>
          </div>
        ) : (
          <div className={styles.rows}>
            {grants.map((grant) => {
              const kind = grant.kind === 'adapter' ? 'adapter' : 'plugin';
              const displayName = packageDisplayName(grant.id, kind);
              const detailHref = packageDetailPath(grant.id, returnTo);
              const provenanceText = grant.artifactSha256
                ? `sha256:${grant.artifactSha256.slice(0, 12)}`
                : grant.resolvedPath
                  ? formatCompactPath(grant.resolvedPath)
                  : grant.source;
              const provenanceTitle = grant.artifactSha256 ?? grant.resolvedPath ?? grant.source;
              const scopeLabel = grant.scope === 'platform'
                ? t('plugins.scope.platform', undefined, 'Platform')
                : t('plugins.scope.project', undefined, 'Project');
              const menuItems = [
                {
                  key: 'open',
                  label: t('plugins.sources.openPackage', undefined, 'Open package'),
                  onClick: () => navigate(detailHref),
                },
                ...(grant.artifactSha256
                  ? [{
                      key: 'copy-sha',
                      label: t('plugins.sources.copyDigest', undefined, 'Copy SHA-256'),
                      onClick: () => handleCopy(grant.artifactSha256!, t('plugins.detail.cliCopied', undefined, 'Copied')),
                    }]
                  : grant.resolvedPath
                    ? [{
                        key: 'copy-path',
                        label: t('plugins.sources.copyPath', undefined, 'Copy path'),
                        onClick: () => handleCopy(grant.resolvedPath!, t('plugins.detail.cliCopied', undefined, 'Copied')),
                      }]
                    : []),
                ...(canManageTrust
                  ? [{
                      key: 'revoke',
                      label: t('plugins.trust.revokeTrust', undefined, 'Revoke trust'),
                      danger: true,
                      onClick: () => setPendingRevokeGrant(grant),
                    }]
                  : []),
              ];

              return (
                <article key={`${grant.scope}:${grant.projectId ?? ''}:${grant.kind}:${grant.id}`} className={styles.sourceRow}>
                  <PackageMark kind={kind} name={displayName} identity={grant.id} />
                  <div className={styles.sourceRowMain}>
                    <div className={styles.sourceRowTitle}>
                      <UITooltip title={grant.id}>
                        <Link className={styles.name} to={detailHref}>
                          {displayName}
                        </Link>
                      </UITooltip>
                      <code className={styles.sourceRowId}>{grant.id}</code>
                      <UITag color="green">
                        {grant.mode === 'live-dev-path'
                          ? t('plugins.sources.modeLiveDevPath', undefined, 'Live dev path')
                          : t('plugins.sources.modePinned', { version: grant.version }, 'Pinned v{version}')}
                      </UITag>
                    </div>
                    <div className={styles.sourceRowMeta}>
                      <UITooltip title={provenanceTitle}>
                        <code>{provenanceText}</code>
                      </UITooltip>
                    </div>
                  </div>
                  <div className={styles.sourceRowRail}>
                    <span className={styles.sourceRowRailPrimary}>
                      {`${scopeLabel} · ${grant.grantedBy}`}
                    </span>
                    <span className={styles.sourceRowRailSecondary}>
                      {formatGrantedDate(grant.grantedAt, locale)}
                    </span>
                  </div>
                  <div className={styles.sourceRowActions}>
                    <UIDropdown trigger={['click']} menu={{ items: menuItems }}>
                      <UIButton
                        variant="text"
                        aria-label={t('plugins.installed.moreActionsAria', { name: displayName }, 'More actions for {name}')}
                        icon={<UIIcon name="more-horizontal" />}
                      />
                    </UIDropdown>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <AddRegistrySourceModal
        open={addModalOpen}
        onClose={() => onAddModalClose?.()}
        onAdded={() => {
          void queryClient.invalidateQueries({ queryKey: ['marketplace', 'sources'] });
          messageApi.success(t('plugins.sources.addedToast', undefined, 'Registry source saved.'));
        }}
      />

      <UIModal
        open={Boolean(pendingRemoveSource)}
        onCancel={() => { if (!removingSource) setPendingRemoveSource(null); }}
        title={t('plugins.sources.removeConfirmTitle', { name: pendingRemoveSource?.name ?? '' }, 'Remove registry “{name}”?')}
        footer={(
          <>
            <UIButton onClick={() => setPendingRemoveSource(null)} disabled={removingSource}>
              {t('plugins.common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton danger variant="primary" loading={removingSource} onClick={() => { void confirmRemoveSource(); }}>
              {t('plugins.sources.removeSource', undefined, 'Remove source')}
            </UIButton>
          </>
        )}
      >
        {pendingRemoveSource && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
              {t(
                'plugins.sources.removeConfirmDesc',
                { name: pendingRemoveSource.name, url: pendingRemoveSource.url },
                'Packages will no longer resolve from {name} ({url}). Already installed packages remain intact.',
              )}
            </p>
            {(pendingRemoveSource.tier === 'official' || pendingRemoveSource.kind === 'npm') && (
              <UIAlert
                variant="warning"
                showIcon
                message={t(
                  'plugins.sources.removeDefaultWarning',
                  undefined,
                  'This is a default registry source. Removing it may prevent discovering or updating official packages.',
                )}
              />
            )}
          </div>
        )}
      </UIModal>

      <UIModal
        open={Boolean(pendingRevokeGrant)}
        onCancel={() => { if (!revokingGrant) setPendingRevokeGrant(null); }}
        title={t('plugins.sources.revokeConfirmTitle', { name: pendingRevokeGrant?.id ?? '' }, 'Revoke trust for {name}?')}
        footer={(
          <>
            <UIButton onClick={() => setPendingRevokeGrant(null)} disabled={revokingGrant}>
              {t('plugins.common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton danger variant="primary" loading={revokingGrant} onClick={() => { void confirmRevokeGrant(); }}>
              {t('plugins.trust.revokeTrust', undefined, 'Revoke trust')}
            </UIButton>
          </>
        )}
      >
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: 13 }}>
          {t(
            'plugins.sources.revokeConfirmDesc',
            undefined,
            'Execution and Studio UI for this package will be paused immediately until an admin approves it again.',
          )}
        </p>
      </UIModal>
    </>
  );
}
