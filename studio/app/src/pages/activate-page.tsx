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
import { UIAlert, UIAuthShell, UIButton, UIInputPassword } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import styles from './account-pages.module.css';

export function ActivatePage() {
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
      setError('Passwords do not match');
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
          setError('This invite link is invalid or expired');
        } else {
          setError(failure.message);
        }
        return;
      }

      window.location.replace('/');
    } catch {
      setError('Activation failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <UIAuthShell
      title="Set your password"
      description="Choose a password to activate your account."
      maxWidth={400}
    >
      <form
        aria-label="activate form"
        onSubmit={(e) => { void handleSubmit(e); }}
        noValidate
      >
        <div className={styles.field}>
          <label htmlFor="activate-password" className={styles.label}>
            Password
          </label>
          <UIInputPassword
            id="activate-password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label htmlFor="activate-confirm" className={styles.label}>
            Confirm password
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
          {loading ? 'Activating…' : 'Activate account'}
        </UIButton>
      </form>
    </UIAuthShell>
  );
}
