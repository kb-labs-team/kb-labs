/**
 * @module @kb-labs/studio-app/pages/sessions-page
 *
 * Active sessions management page (ADR-0020, Phase 2.6).
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIEmptyState,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UIStatusMark,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

interface SessionFamily {
  familyId: string;
  userAgent: string;
  ipFirst: string;
  lastUsedAt: string;
  isCurrent: boolean;
}

export function SessionsPage() {
  const { t } = useLocale();
  const [sessions, setSessions] = React.useState<SessionFamily[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [pendingAction, setPendingAction] = React.useState<{ type: 'one'; familyId: string } | { type: 'all' } | null>(null);
  const [acting, setActing] = React.useState(false);

  const loadSessions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await authClient.fetch<SessionFamily[]>('/auth/sessions');
      setSessions(data);
    } catch {
      setError(t('auth.sessions.loadError', undefined, 'Failed to load sessions'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const confirmAction = async () => {
    if (!pendingAction) {
      return;
    }
    setActing(true);
    try {
      if (pendingAction.type === 'one') {
        await authClient.fetch<unknown>(`/auth/sessions/${pendingAction.familyId}/revoke`, { method: 'POST' });
      } else {
        await authClient.fetch<unknown>('/auth/sessions/revoke-all', { method: 'POST' });
      }
      setPendingAction(null);
      await loadSessions();
    } catch {
      setError(
        pendingAction.type === 'one'
          ? t('auth.sessions.revokeError', undefined, 'Failed to revoke session')
          : t('auth.sessions.revokeAllError', undefined, 'Failed to sign out all devices'),
      );
    } finally {
      setActing(false);
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('auth.sessions.title', undefined, 'Active sessions')}
        description={t('auth.sessions.description', undefined, 'Manage your active sessions across devices.')}
      />
      <p className={styles.linkRow}>
        <Link to="/account/tokens">{t('auth.sessions.manageApiTokens', undefined, 'Manage API tokens')}</Link>
      </p>

      {loading && <UISkeleton active avatar lines={4} />}
      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" showIcon message={error} />
        </div>
      )}

      {!loading && sessions.length === 0 && !error && (
        <UIEmptyState
          title={t('auth.sessions.emptyTitle', undefined, 'No active sessions')}
          description={t('auth.sessions.emptyDescription', undefined, 'Signed-in devices will appear here.')}
        />
      )}

      {!loading && sessions.length > 0 && (
        <>
          <ul className={styles.sessionList}>
            {sessions.map((session) => (
              <li key={session.familyId} className={styles.sessionRow}>
                <div className={styles.sessionInfo}>
                  <div className={styles.sessionTitle}>
                    <span>{session.userAgent}</span>
                    {session.isCurrent && (
                      <UIStatusMark tone="info" label={t('auth.sessions.current', undefined, 'Current')} />
                    )}
                  </div>
                  <div className={styles.sessionMeta}>
                    {session.ipFirst} · {t('auth.sessions.lastUsed', undefined, 'Last used')} <UITimestamp value={session.lastUsedAt} mode="relative" />
                  </div>
                </div>

                {!session.isCurrent && (
                  <UIButton
                    size="small"
                    danger
                    onClick={() => setPendingAction({ type: 'one', familyId: session.familyId })}
                  >
                    {t('auth.sessions.revoke', undefined, 'Revoke')}
                  </UIButton>
                )}
              </li>
            ))}
          </ul>

          <UIButton
            danger
            onClick={() => setPendingAction({ type: 'all' })}
          >
            {t('auth.sessions.signOutAll', undefined, 'Sign out all other devices')}
          </UIButton>
        </>
      )}

      <UIConfirmModal
        open={pendingAction !== null}
        title={pendingAction?.type === 'all'
          ? t('auth.sessions.confirmRevokeAllTitle', undefined, 'Sign out all other devices?')
          : t('auth.sessions.confirmRevokeTitle', undefined, 'Revoke session?')}
        description={
          pendingAction?.type === 'all'
            ? t('auth.sessions.confirmRevokeAllDescription', undefined, 'Every other active device will be signed out immediately.')
            : t('auth.sessions.confirmRevokeDescription', undefined, 'This device will be signed out immediately.')
        }
        confirmLabel={pendingAction?.type === 'all'
          ? t('auth.sessions.confirmRevokeAllLabel', undefined, 'Sign out all')
          : t('auth.sessions.revoke', undefined, 'Revoke')}
        danger
        loading={acting}
        onCancel={() => setPendingAction(null)}
        onConfirm={confirmAction}
      />
    </UIPage>
  );
}
