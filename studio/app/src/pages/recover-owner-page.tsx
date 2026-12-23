/**
 * @module @kb-labs/studio-app/pages/recover-owner-page
 *
 * Break-Glass Owner Recovery page (`/recover`, ADR-0063 §3.4, `S-400.6`, `S-400.15`).
 *
 * Security invariants (`INV-08`):
 *   - NEVER reads or writes recovery codes in URL query strings, URL hashes,
 *     route parameters, Web Storage, logs, or error text.
 *   - Scrubs any accidental query/hash from `window.location` on mount via
 *     `history.replaceState` so browser history remains 100% secret-free.
 *   - Injects `<meta name="referrer" content="no-referrer" />`.
 *   - Submits `{ code }` strictly in the JSON request body to `POST /api/auth/recover`,
 *     refreshes AuthProvider session state, and navigates to `/admin/users`.
 */

import * as React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert, UIAuthShell, UIButton, UIInputPassword } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import { authUrl } from '../auth/api-base.js';
import { AuthContext } from '../auth/auth-provider.js';
import styles from './account-pages.module.css';

export function RecoverOwnerPage() {
  const navigate = useNavigate();
  const auth = React.useContext(AuthContext);
  const { t } = useLocale();

  const [code, setCode] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  // Enforce no-referrer and scrub any query/hash on mount so URLs & history never hold secrets (INV-08).
  React.useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      (window.location.search.length > 0 || window.location.hash.length > 0) &&
      typeof window.history?.replaceState === 'function'
    ) {
      window.history.replaceState(null, '', '/recover');
    }

    const existing = document.querySelector('meta[name="referrer"]');
    if (existing) {
      return;
    }
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => {
      if (meta.parentNode) {
        meta.parentNode.removeChild(meta);
      }
    };
  }, []);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmed = code.trim();
    if (!trimmed) {
      setError(t('auth.recover.codeRequired', undefined, 'Recovery code is required'));
      return;
    }

    setLoading(true);
    try {
      const response = await fetch(authUrl('/auth/recover'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: trimmed }),
      });

      // Immediately clear the in-memory secret regardless of outcome.
      setCode('');

      if (!response.ok) {
        if (response.status === 429) {
          setError(t('auth.recover.rateLimited', undefined, 'Too many recovery attempts. Please wait and try again.'));
          return;
        }
        const payload = await response.json().catch(() => null);
        const failure = payload ? normalizeStudioFailure(payload) : null;
        if (!failure || failure.code === 'KB_AUTH_RECOVERY_INVALID' || response.status === 401) {
          setError(t('auth.recover.invalidCode', undefined, 'Invalid or expired recovery code'));
        } else {
          setError(t('auth.recover.failed', undefined, 'Recovery code verification failed. Issue a fresh code offline and try again.'));
        }
        return;
      }

      if (auth?.refreshSession) {
        await auth.refreshSession();
      }
      navigate('/admin/users', { replace: true });
    } catch {
      setCode('');
      setError(t('auth.recover.gatewayUnreachable', undefined, 'Could not reach the Gateway. Verify platform services are running and try again.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <UIAuthShell
      title={t('auth.recover.title', undefined, 'Owner break-glass recovery')}
      description={t(
        'auth.recover.description',
        undefined,
        'Enter the single-use recovery code written to .kb/recovery/owner-recovery.code by kb-create doctor --recover.',
      )}
      maxWidth={420}
    >
      <form
        aria-label={t('auth.recover.formAriaLabel', undefined, 'owner recovery form')}
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        autoComplete="off"
        noValidate
      >
        <div className={styles.field}>
          <label htmlFor="recovery-code" className={styles.label}>
            {t('auth.recover.codeLabel', undefined, 'Recovery code')}
          </label>
          <UIInputPassword
            id="recovery-code"
            autoComplete="off"
            spellCheck={false}
            required
            value={code}
            onChange={(event) => setCode(event.target.value)}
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
            ? t('auth.recover.verifying', undefined, 'Verifying…')
            : t('auth.recover.submit', undefined, 'Recover Owner session')}
        </UIButton>

        <p className={styles.linkRow} style={{ marginTop: 16, marginBottom: 0 }}>
          <Link to="/login">{t('auth.recover.backToSignIn', undefined, 'Back to sign in')}</Link>
        </p>
      </form>
    </UIAuthShell>
  );
}
