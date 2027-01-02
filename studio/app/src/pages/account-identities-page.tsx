/**
 * @module @kb-labs/studio-app/pages/account-identities-page
 *
 * Self-service sign-in methods page (`/account/identities`, `S-506.14`):
 * - Consumes `#linkProof=...` hash fragment on return from `/api/auth/oauth/:id/start?link=1`,
 *   clears the hash immediately via `history.replaceState`, and posts to
 *   `POST /auth/users/:id/identities`.
 * - Lists password status + linked external identities with last-method unlink guard.
 * - Surfaces `email_collision` warnings clearly.
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIPage,
  UIPageHeader,
  UISkeletonList,
  UIStatusBadge,
  UIText,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import {
  useUnlinkUserIdentityMutation,
  useUserIdentitiesQuery,
} from '@/auth/use-auth-queries';
import {
  authAdminClient,
  extractGatewayError,
  isOwnerStepUpRequiredError,
  type UserIdentityRecord,
} from '@/auth/auth-admin-client';
import { OwnerStepUpModal } from '@/components/auth/owner-step-up-modal';
import pageStyles from './admin-authentication-page.module.css';

interface PublicProviderItem {
  id: string;
  label?: string;
  kind?: string;
  flows?: string[];
  operationalState?: string;
}

export function AccountIdentitiesPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const userId = auth.status === 'authenticated' ? auth.user.userId : undefined;
  const identitiesQuery = useUserIdentitiesQuery(userId, Boolean(userId));
  const unlinkMutation = useUnlinkUserIdentityMutation(userId ?? '');

  const [allProviders, setAllProviders] = React.useState<PublicProviderItem[]>([]);
  const [unlinkTarget, setUnlinkTarget] = React.useState<UserIdentityRecord | null>(null);
  const [stepUpOpen, setStepUpOpen] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [linkingProof, setLinkingProof] = React.useState(false);
  const proofHandledRef = React.useRef(false);

  // Load all configured public providers for label resolution + redirect SSO linking.
  React.useEffect(() => {
    let active = true;
    fetch('/api/auth/providers', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : { providers: [] }))
      .then((payload: unknown) => {
        if (!active) return;
        const obj = payload as { providers?: PublicProviderItem[]; data?: { providers?: PublicProviderItem[] } };
        const list = Array.isArray(obj?.providers)
          ? obj.providers
          : Array.isArray(obj?.data?.providers)
            ? obj.data.providers
            : [];
        setAllProviders(list);
      })
      .catch(() => {
        if (active) setAllProviders([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const availableProviders = React.useMemo(
    () => allProviders.filter((p) => p.kind === 'redirect' || Boolean(p.flows?.includes('redirect'))),
    [allProviders],
  );

  const providerLabelById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of allProviders) {
      map.set(p.id, p.label ?? p.id);
    }
    return map;
  }, [allProviders]);

  // Consume `#linkProof=...` once and immediately scrub it from browser history (`S-506.14`).
  React.useEffect(() => {
    if (!userId || proofHandledRef.current || typeof window === 'undefined') {
      return;
    }
    const hash = window.location.hash;
    if (!hash || !hash.includes('linkProof=')) {
      return;
    }
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    const linkProofToken = params.get('linkProof');
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    if (!linkProofToken) {
      return;
    }
    proofHandledRef.current = true;
    setLinkingProof(true);
    setStatusMessage(null);
    authAdminClient
      .linkUserIdentity(userId, { linkProofToken })
      .then(async () => {
        await Promise.all([identitiesQuery.refetch(), auth.refreshSession?.()]);
        setStatusMessage({
          type: 'success',
          text: t('auth.identities.linkedSuccess', undefined, 'External sign-in method linked.'),
        });
      })
      .catch((err) => {
        if (isOwnerStepUpRequiredError(err)) {
          setStepUpOpen(true);
          return;
        }
        setStatusMessage({
          type: 'error',
          text:
            extractGatewayError(err).message ??
            t('auth.identities.linkError', undefined, 'Could not link external identity.'),
        });
      })
      .finally(() => {
        setLinkingProof(false);
      });
  }, [userId, identitiesQuery, auth, t]);

  const identities = identitiesQuery.data ?? [];
  const hasPassword = auth.status === 'authenticated' ? Boolean(auth.user.hasPassword) : false;
  const totalMethods = (hasPassword ? 1 : 0) + identities.length;
  const hasCollision =
    (auth.status === 'authenticated' &&
      Boolean(auth.user.accountWarnings?.some((w) => w.code === 'email_collision'))) ||
    identities.some((i) => i.conflictStatus === 'email_collision');

  const handleStartLink = (providerId: string) => {
    const targetUrl = `/api/auth/oauth/${encodeURIComponent(providerId)}/start?link=1&returnTo=${encodeURIComponent('/account/identities')}`;
    if (
      auth.status === 'authenticated' &&
      auth.user.isOwner &&
      (!auth.user.ownerStepUpUntil || auth.user.ownerStepUpUntil <= Date.now())
    ) {
      setStepUpOpen(true);
      return;
    }
    window.location.assign(targetUrl);
  };

  const confirmUnlink = async () => {
    if (!unlinkTarget || !userId) return;
    setStatusMessage(null);
    try {
      await unlinkMutation.mutateAsync(unlinkTarget.identityId);
      setUnlinkTarget(null);
      await auth.refreshSession?.();
      setStatusMessage({
        type: 'success',
        text: t('auth.identities.unlinkedSuccess', undefined, 'External sign-in method removed.'),
      });
    } catch (err) {
      setUnlinkTarget(null);
      if (isOwnerStepUpRequiredError(err)) {
        setStepUpOpen(true);
        return;
      }
      const parsed = extractGatewayError(err);
      setStatusMessage({
        type: 'error',
        text:
          parsed.code === 'KB_AUTH_LAST_METHOD_LOCKOUT' ||
          parsed.code === 'KB_AUTH_OWNER_LOCKOUT_PREVENTED'
            ? t(
                'auth.identities.lastMethodError',
                undefined,
                'Cannot unlink your last remaining sign-in method.',
              )
            : parsed.message ??
              t('auth.identities.unlinkError', undefined, 'Failed to unlink sign-in method.'),
      });
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('auth.identities.title', undefined, 'Sign-in methods')}
        description={t(
          'auth.identities.subtitle',
          undefined,
          'Manage password and external SSO accounts linked to your KB Labs identity.',
        )}
      />

      <div className={pageStyles.sectionStack}>
        {hasCollision && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'auth.identities.collisionWarning',
              undefined,
              'An external SSO sign-in matched your email address. Link that provider below to confirm ownership.',
            )}
          />
        )}

        {statusMessage && (
          <UIAlert
            variant={statusMessage.type}
            showIcon
            closable
            onClose={() => setStatusMessage(null)}
            message={statusMessage.text}
          />
        )}

        {linkingProof && (
          <UIAlert
            variant="info"
            showIcon
            message={t('auth.identities.linking', undefined, 'Completing identity link…')}
          />
        )}

        <div className={pageStyles.groupBlock}>
          <h2 className={pageStyles.groupTitle}>
            {t('auth.identities.passwordMethod', undefined, 'Email & Password')}
          </h2>
          <div className={pageStyles.panel}>
            <div className={pageStyles.passwordRow}>
              <div className={pageStyles.providerMeta}>
                <UIText weight="semibold" size="sm">
                  {t('auth.identities.passwordMethod', undefined, 'Email & Password')}
                </UIText>
                <UIText as="p" size="xs" color="secondary" mb={0}>
                  {hasPassword
                    ? t('auth.identities.passwordConfigured', undefined, 'Password sign-in is enabled on your account.')
                    : t('auth.identities.passwordNotSet', undefined, 'No password configured. You sign in via SSO.')}
                </UIText>
              </div>
              <UIStatusBadge status={hasPassword ? 'active' : 'disabled'} />
            </div>
          </div>
        </div>

        <div className={pageStyles.groupBlock}>
          <h2 className={pageStyles.groupTitle}>
            {t('auth.identities.linkedTitle', undefined, 'Linked external identities')}
          </h2>
          <div className={pageStyles.panel}>
            {identitiesQuery.isLoading ? (
              <div className={pageStyles.panelPadded}>
                <UISkeletonList rows={2} />
              </div>
            ) : identities.length === 0 ? (
              <div className={pageStyles.passwordRow}>
                <UIText size="sm" color="secondary">
                  {t('auth.identities.noneLinked', undefined, 'No external SSO identities are linked to your account.')}
                </UIText>
              </div>
            ) : (
              <div>
                {identities.map((ident, idx) => {
                  const isLastMethod = totalMethods <= 1;
                  const isLastRow = idx === identities.length - 1;
                  const friendlyLabel = ident.providerId
                    ? (providerLabelById.get(ident.providerId) ?? ident.providerId)
                    : ident.providerNamespaceId;
                  return (
                    <div
                      key={ident.identityId}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 16,
                        flexWrap: 'wrap',
                        padding: '14px 16px',
                        borderBottom: isLastRow ? 'none' : '1px solid var(--border-primary)',
                      }}
                    >
                      <div className={pageStyles.providerMeta}>
                        <div className={pageStyles.providerTitleLine}>
                          <UIText weight="medium" size="sm">
                            {friendlyLabel}
                          </UIText>
                          {ident.providerId && friendlyLabel !== ident.providerId && (
                            <span className={pageStyles.providerId}>{ident.providerId}</span>
                          )}
                        </div>
                        <UIText as="p" size="xs" color="secondary" mb={0}>
                          {ident.externalEmail ?? ident.externalUsername ?? ident.externalId}
                        </UIText>
                        {ident.lastLoginAt && (
                          <UIText size="xs" color="tertiary">
                            <UITimestamp value={ident.lastLoginAt} />
                          </UIText>
                        )}
                      </div>
                      <UIButton
                        size="small"
                        danger
                        disabled={isLastMethod}
                        title={
                          isLastMethod
                            ? t(
                                'auth.identities.lastMethodError',
                                undefined,
                                'Cannot unlink your last remaining sign-in method.',
                              )
                            : undefined
                        }
                        onClick={() => setUnlinkTarget(ident)}
                      >
                        {t('auth.identities.unlink', undefined, 'Unlink')}
                      </UIButton>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {availableProviders.length > 0 && (
          <div className={pageStyles.groupBlock}>
            <h2 className={pageStyles.groupTitle}>
              {t('auth.identities.addTitle', undefined, 'Link another provider')}
            </h2>
            <div className={pageStyles.panel}>
              <div className={pageStyles.passwordRow} style={{ flexWrap: 'wrap', justifyContent: 'flex-start', gap: 10 }}>
                {availableProviders.map((provider) => (
                  <UIButton
                    key={provider.id}
                    onClick={() => handleStartLink(provider.id)}
                    disabled={provider.operationalState === 'unavailable'}
                  >
                    {t(
                      'auth.identities.linkProvider',
                      { provider: provider.label ?? provider.id },
                      'Link {provider}',
                    )}
                  </UIButton>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <UIConfirmModal
        open={Boolean(unlinkTarget)}
        title={t('auth.identities.unlinkConfirmTitle', undefined, 'Unlink external identity?')}
        description={t(
          'auth.identities.unlinkConfirmBody',
          { provider: unlinkTarget?.providerId ?? unlinkTarget?.providerNamespaceId ?? '' },
          'You will no longer be able to sign in with {provider} unless you link it again.',
        )}
        confirmLabel={t('auth.identities.unlink', undefined, 'Unlink')}
        danger
        loading={unlinkMutation.isPending}
        onCancel={() => setUnlinkTarget(null)}
        onConfirm={() => {
          void confirmUnlink();
        }}
      />

      <OwnerStepUpModal
        open={stepUpOpen}
        onClose={() => setStepUpOpen(false)}
        onVerified={() => {
          void identitiesQuery.refetch();
        }}
        returnPath="/account/identities"
        ssoProviders={availableProviders
          .filter((p) => p.operationalState === 'operational')
          .map((p) => ({ id: p.id, label: p.label ?? p.id }))}
        passwordEnabled={hasPassword}
      />
    </UIPage>
  );
}
