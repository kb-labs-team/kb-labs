import * as React from 'react';
import { useParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert, UIAuthShell, UIButton, UIInputPassword } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import styles from './account-pages.module.css';

export function ResetPasswordPage() {
  const { t } = useLocale();
  const { token } = useParams<{ token: string }>();
  const [password, setPassword] = React.useState('');
  const [confirm, setConfirm] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  React.useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => { document.head.removeChild(meta); };
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (password !== confirm) {
      setError(t('auth.resetPassword.passwordsDoNotMatch', undefined, 'Passwords do not match'));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/auth/password/reset', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword: password }),
      });
      if (!response.ok) {
        const failure = normalizeStudioFailure(await response.json());
        setError(failure.message);
        return;
      }
      window.location.replace('/login?password-reset=success');
    } catch {
      setError(t('auth.resetPassword.gatewayUnreachable', undefined, 'Could not reach the Gateway. Check your connection and try again.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <UIAuthShell
      title={t('auth.resetPassword.title', undefined, 'Reset your password')}
      description={t('auth.resetPassword.description', undefined, 'Choose a new password for your account.')}
      maxWidth={400}
    >
      <form onSubmit={(event) => { void submit(event); }}>
        <div className={styles.field}>
          <label htmlFor="reset-password" className={styles.label}>
            {t('auth.resetPassword.newPassword', undefined, 'New password')}
          </label>
          <UIInputPassword
            id="reset-password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label htmlFor="reset-confirm" className={styles.label}>
            {t('auth.resetPassword.confirmPassword', undefined, 'Confirm password')}
          </label>
          <UIInputPassword
            id="reset-confirm"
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
            ? t('auth.resetPassword.saving', undefined, 'Saving…')
            : t('auth.resetPassword.submit', undefined, 'Set new password')}
        </UIButton>
      </form>
    </UIAuthShell>
  );
}
