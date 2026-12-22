/**
 * @module @kb-labs/studio-app/pages/change-password-page
 *
 * Password change page (ADR-0020, Phase 2.7).
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAlert, UIButton, UIField, UIInputPassword, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

export function ChangePasswordPage() {
  const { t } = useLocale();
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
      setError({ message: t('auth.changePassword.tooShort', undefined, 'New password must be at least 8 characters') });
      return;
    }

    if (newPwd !== confirm) {
      setError({ message: t('auth.changePassword.passwordsDoNotMatch', undefined, 'Passwords do not match') });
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
        title={t('auth.changePassword.title', undefined, 'Change password')}
        description={t('auth.changePassword.description', undefined, 'Update your password. Other active devices will be signed out.')}
      />

      <div className={styles.accountForm}>
        {success && (
          <div role="status" className={styles.statusMessage}>
            <UIAlert
              variant="success"
              showIcon
              message={t('auth.changePassword.success', undefined, 'Your password has been changed. Other devices have been signed out.')}
            />
          </div>
        )}

        <form
          aria-label={t('auth.changePassword.formAriaLabel', undefined, 'change password form')}
          onSubmit={(e) => { void handleSubmit(e); }}
          style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
          noValidate
        >
          <UIField label={t('auth.changePassword.currentPassword', undefined, 'Current password')} htmlFor="pwd-current" required>
            <UIInputPassword
              id="pwd-current"
              autoComplete="current-password"
              required
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </UIField>

          <UIField
            label={t('auth.changePassword.newPassword', undefined, 'New password')}
            htmlFor="pwd-new"
            required
            hint={t('auth.changePassword.newPasswordHint', undefined, 'Minimum 8 characters.')}
          >
            <UIInputPassword
              id="pwd-new"
              autoComplete="new-password"
              required
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
            />
          </UIField>

          <UIField label={t('auth.changePassword.confirmNewPassword', undefined, 'Confirm new password')} htmlFor="pwd-confirm" required>
            <UIInputPassword
              id="pwd-confirm"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </UIField>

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

          <div>
            <UIButton
              htmlType="submit"
              variant="primary"
              loading={loading}
              disabled={loading}
            >
              {loading
                ? t('auth.changePassword.changing', undefined, 'Changing…')
                : t('auth.changePassword.submit', undefined, 'Change password')}
            </UIButton>
          </div>
        </form>
      </div>
    </UIPage>
  );
}
