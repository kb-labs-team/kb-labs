import * as React from 'react';
import { useParams } from 'react-router-dom';
import { UIAlert, UIAuthShell, UIButton, UIInputPassword } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import styles from './account-pages.module.css';

export function ResetPasswordPage() {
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
    if (password !== confirm) { setError('Passwords do not match'); return; }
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
      setError('Could not reach the Gateway. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <UIAuthShell
      title="Reset your password"
      description="Choose a new password for your account."
      maxWidth={400}
    >
      <form onSubmit={(event) => { void submit(event); }}>
        <div className={styles.field}>
          <label htmlFor="reset-password" className={styles.label}>
            New password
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
            Confirm password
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
          {loading ? 'Saving…' : 'Set new password'}
        </UIButton>
      </form>
    </UIAuthShell>
  );
}
