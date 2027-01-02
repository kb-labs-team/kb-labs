/**
 * @module @kb-labs/studio-app/pages/activate-page
 *
 * Invite activation page (ADR-0020, evolved for `S-507.13`):
 *   - Injects `<meta name="referrer" content="no-referrer">`
 *   - Calls `POST /api/auth/invites/inspect` with `{ token }` on mount
 *   - Renders password form (`password`), SSO buttons (`sso-only`), or both (`any`)
 *   - Starts SSO strictly via `POST /api/auth/invites/start-sso` (never putting the token in URL)
 */

import * as React from 'react';
import { Link, useParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIAuthShell,
  UIBox,
  UIButton,
  UIDivider,
  UIInputPassword,
  UISkeletonList,
  UIText,
} from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import {
  inspectInviteToken,
  startInviteSso,
  type InviteInspectResponse,
} from '@/auth/auth-admin-client';
import styles from './account-pages.module.css';

export function ActivatePage() {
  const { t } = useLocale();
  const { token } = useParams<{ token: string }>();

  const [inspectLoading, setInspectLoading] = React.useState(true);
  const [inviteInfo, setInviteInfo] = React.useState<InviteInspectResponse | null>(null);
  const [inspectError, setInspectError] = React.useState<string | null>(null);
  const [startingProviderId, setStartingProviderId] = React.useState<string | null>(null);

  const [password, setPassword] = React.useState('');
  const [confirm, setConfirm] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  // Inject no-referrer meta tag to prevent token leaking via Referer headers.
  React.useEffect(() => {
    const existing = document.querySelector('meta[name="referrer"]');
    if (existing) { return; }

    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);

    return () => {
      document.head.removeChild(meta);
    };
  }, []);

  React.useEffect(() => {
    if (!token) {
      setInspectError(
        t('auth.activate.invalidOrExpiredInvite', undefined, 'This invite link is invalid or expired'),
      );
      setInspectLoading(false);
      return;
    }
    let active = true;
    setInspectLoading(true);
    setInspectError(null);
    inspectInviteToken(token)
      .then((res) => {
        if (!active) return;
        if (!res.ok) {
          setInspectError(
            t('auth.activate.invalidOrExpiredInvite', undefined, 'This invite link is invalid or expired'),
          );
          return;
        }
        setInviteInfo(res.data);
      })
      .catch(() => {
        if (!active) return;
        setInspectError(
          t('auth.activate.failed', undefined, 'Activation failed. Please try again.'),
        );
      })
      .finally(() => {
        if (active) setInspectLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token, t]);

  const handleStartSso = async (providerId: string) => {
    if (!token) return;
    setError(null);
    setStartingProviderId(providerId);
    try {
      const res = await startInviteSso(token, providerId);
      if (!res.ok) {
        setError(
          res.message ??
            t('auth.activate.ssoStartFailed', undefined, 'Could not start SSO activation. Please try again.'),
        );
        return;
      }
      window.location.replace(res.redirectUrl);
    } catch {
      setError(
        t('auth.activate.ssoStartFailed', undefined, 'Could not start SSO activation. Please try again.'),
      );
    } finally {
      setStartingProviderId(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (password !== confirm) {
      setError(t('auth.activate.passwordsDoNotMatch', undefined, 'Passwords do not match'));
      return;
    }

    setLoading(true);
    try {
      const res = await fetch('/api/auth/activate', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password }),
      });

      if (!res.ok) {
        const failure = normalizeStudioFailure(await res.json());
        if (failure.code === 'KB_AUTH_INVALID_INVITE') {
          setError(t('auth.activate.invalidOrExpiredInvite', undefined, 'This invite link is invalid or expired'));
        } else {
          setError(failure.message);
        }
        return;
      }

      window.location.replace('/');
    } catch {
      setError(t('auth.activate.failed', undefined, 'Activation failed. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  if (inspectLoading) {
    return (
      <UIAuthShell
        title={t('auth.activate.title', undefined, 'Activate your account')}
        description={t('auth.activate.checking', undefined, 'Checking your invitation…')}
        maxWidth={400}
      >
        <UISkeletonList rows={3} />
      </UIAuthShell>
    );
  }

  if (inspectError || !inviteInfo) {
    return (
      <UIAuthShell
        title={t('auth.activate.invalidTitle', undefined, 'Invitation unavailable')}
        maxWidth={400}
      >
        <div className={styles.formError}>
          <UIAlert
            variant="error"
            message={
              inspectError ??
              t('auth.activate.invalidOrExpiredInvite', undefined, 'This invite link is invalid or expired')
            }
            showIcon
          />
        </div>
        <UIBox mt={4}>
          <Link to="/login">
            <UIButton variant="default" className={styles.submit}>
              {t('auth.activate.backToLogin', undefined, 'Back to sign in')}
            </UIButton>
          </Link>
        </UIBox>
      </UIAuthShell>
    );
  }

  const showSso =
    (inviteInfo.authMode === 'sso-only' || inviteInfo.authMode === 'any') &&
    inviteInfo.allowedProviders.length > 0;
  const showPassword =
    inviteInfo.authMode === 'password' ||
    (inviteInfo.authMode === 'any' && inviteInfo.allowPassword);

  const shellTitle =
    inviteInfo.authMode === 'sso-only'
      ? t('auth.activate.ssoTitle', undefined, 'Activate with SSO')
      : t('auth.activate.title', undefined, 'Set your password');
  const shellDescription = inviteInfo.emailHint
    ? t(
        'auth.activate.descriptionForEmail',
        { email: inviteInfo.emailHint },
        'Activating invitation for {email}.',
      )
    : t('auth.activate.description', undefined, 'Choose how to activate your account.');

  return (
    <UIAuthShell
      title={shellTitle}
      description={shellDescription}
      maxWidth={400}
    >
      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" message={error} showIcon />
        </div>
      )}

      {showSso && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: showPassword ? 4 : 0 }}>
          {inviteInfo.allowedProviders.map((provider) => (
            <UIButton
              key={provider.id}
              variant={showPassword ? 'default' : 'primary'}
              loading={startingProviderId === provider.id}
              disabled={
                Boolean(startingProviderId) || provider.operationalState === 'unavailable'
              }
              className={styles.submit}
              onClick={() => {
                void handleStartSso(provider.id);
              }}
            >
              {t(
                'auth.activate.continueWithSso',
                { provider: provider.label },
                'Continue with {provider}',
              )}
            </UIButton>
          ))}
        </div>
      )}

      {inviteInfo.authMode === 'sso-only' && !showSso && (
        <UIAlert
          variant="warning"
          showIcon
          message={t(
            'auth.activate.noSsoProviders',
            undefined,
            'No allowed SSO provider is currently available for this invitation. Contact your administrator.',
          )}
        />
      )}

      {showSso && showPassword && (
        <UIDivider>{t('auth.or', undefined, 'or')}</UIDivider>
      )}

      {showPassword && (
        <form
          aria-label={t('auth.activate.formAriaLabel', undefined, 'activate form')}
          onSubmit={(e) => { void handleSubmit(e); }}
          noValidate
        >
          <div className={styles.field}>
            <label htmlFor="activate-password" className={styles.label}>
              {t('auth.activate.password', undefined, 'Password')}
            </label>
            <UIInputPassword
              id="activate-password"
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <UIBox mt={1}>
              <UIText as="p" size="xs" color="secondary" mb={0}>
                {t('auth.activate.passwordHint', undefined, 'Minimum 8 characters.')}
              </UIText>
            </UIBox>
          </div>

          <div className={styles.field}>
            <label htmlFor="activate-confirm" className={styles.label}>
              {t('auth.activate.confirmPassword', undefined, 'Confirm password')}
            </label>
            <UIInputPassword
              id="activate-confirm"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>

          <UIButton
            htmlType="submit"
            variant="primary"
            loading={loading}
            disabled={loading}
            className={styles.submit}
          >
            {loading
              ? t('auth.activate.activating', undefined, 'Activating…')
              : t('auth.activate.submit', undefined, 'Activate account')}
          </UIButton>
        </form>
      )}
    </UIAuthShell>
  );
}
