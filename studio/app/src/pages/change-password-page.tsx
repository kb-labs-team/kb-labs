/**
 * @module @kb-labs/studio-app/pages/change-password-page
 *
 * Password change page (ADR-0020, Phase 2.7).
 *
 * POST /api/auth/password/change with { currentPassword, newPassword }.
 * On success: shows confirmation message; user stays logged in
 * (other devices are signed out server-side by revoking their refresh families).
 */

import * as React from 'react';
import { UIAlert, UIButton, UIInputPassword, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

export function ChangePasswordPage() {
  const [current, setCurrent] = React.useState('');
  const [newPwd, setNewPwd] = React.useState('');
  const [confirm, setConfirm] = React.useState('');
  const [error, setError] = React.useState<{ message: string; hint?: string } | null>(null);
  const [success, setSuccess] = React.useState(false);
  const [loading, setLoading] = React.useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(false);

    if (newPwd.length < 8) {
      setError({ message: 'New password must be at least 8 characters' });
      return;
    }

    if (newPwd !== confirm) {
      setError({ message: 'Passwords do not match' });
      return;
    }

    setLoading(true);
    try {
      await authClient.fetch<unknown>('/auth/password/change', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: newPwd }),
      });

      setSuccess(true);
      setCurrent('');
      setNewPwd('');
      setConfirm('');
    } catch (err: unknown) {
      const body = (err as { body?: { error?: unknown } })?.body;
      const legacyMessage = typeof body?.error === 'string' ? body.error : undefined;
      const failure = normalizeStudioFailure(body);
      setError({
        message: legacyMessage ?? failure.message,
        ...(!legacyMessage && failure.hint ? { hint: failure.hint } : {}),
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title="Change Password"
        description="Update your password. Other active devices will be signed out."
      />

      <div className={styles.accountForm}>
        {success && (
          <div role="status" className={styles.statusMessage}>
            <UIAlert
              variant="success"
              showIcon
              message="Your password has been changed. Other devices have been signed out."
            />
          </div>
        )}

        <form
          aria-label="change password form"
          onSubmit={(e) => { void handleSubmit(e); }}
          noValidate
        >
          <div className={styles.field}>
            <label htmlFor="pwd-current" className={styles.label}>
              Current password
            </label>
            <UIInputPassword
              id="pwd-current"
              autoComplete="current-password"
              required
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="pwd-new" className={styles.label}>
              New password
            </label>
            <UIInputPassword
              id="pwd-new"
              autoComplete="new-password"
              required
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
            />
          </div>

          <div className={styles.field}>
            <label htmlFor="pwd-confirm" className={styles.label}>
              Confirm new password
            </label>
            <UIInputPassword
              id="pwd-confirm"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>

          {error && (
            <div className={styles.formError}>
              <UIAlert
                variant="error"
                showIcon
                message={error.message}
                description={error.hint}
              />
            </div>
          )}

          <UIButton
            htmlType="submit"
            variant="primary"
            loading={loading}
            disabled={loading}
          >
            {loading ? 'Changing…' : 'Change password'}
          </UIButton>
        </form>
      </div>
    </UIPage>
  );
}
