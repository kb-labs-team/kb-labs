/**
 * @module @kb-labs/studio-app/pages/activate-page
 *
 * Invite activation page (ADR-0020, Phase 2.5).
 *
 * Flow:
 *   /activate/:token → user sets a password → POST /api/auth/activate
 *   → success: window.location.replace('/') (strips token & remounts auth)
 *   → error: show message
 */

import * as React from 'react';
import { useParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert, UIAuthShell, UIBox, UIButton, UIInputPassword, UIText } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import styles from './account-pages.module.css';

export function ActivatePage() {
  const { t } = useLocale();
  const { token } = useParams<{ token: string }>();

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

  return (
    <UIAuthShell
      title={t('auth.activate.title', undefined, 'Set your password')}
      description={t('auth.activate.description', undefined, 'Choose a password to activate your account.')}
      maxWidth={400}
    >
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

        {error && (
          <div className={styles.formError}>
            <UIAlert variant="error" message={error} showIcon />
          </div>
        )}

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
    </UIAuthShell>
  );
}
