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
  UISkeletonList,
  UIStatusMark,
  UITimestamp,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import {
  useRevokeAllSessionsMutation,
  useRevokeSessionMutation,
  useSessionsQuery,
} from '../auth/use-auth-queries.js';
import styles from './account-pages.module.css';

function formatSessionDevice(userAgent?: string | null): string {
  const ua = (userAgent ?? '').trim();
  if (!ua || ua.toLowerCase() === 'node' || ua.toLowerCase().startsWith('node/')) {
    return 'CLI / Node';
  }
  const chrome = ua.match(/(?:HeadlessChrome|Chrome|CriOS)\/(\d+)/i);
  const firefox = ua.match(/Firefox\/(\d+)/i);
  const safari = !chrome && ua.match(/Version\/(\d+).*Safari/i);
  const edge = ua.match(/Edg\/(\d+)/i);
  const browser = edge
    ? `Edge ${edge[1]}`
    : chrome
      ? `Chrome ${chrome[1]}`
      : firefox
        ? `Firefox ${firefox[1]}`
        : safari
          ? `Safari ${safari[1]}`
          : '';
  const os = /Mac OS X|macOS/i.test(ua)
    ? 'macOS'
    : /Windows/i.test(ua)
      ? 'Windows'
      : /Linux/i.test(ua)
        ? 'Linux'
        : /iPhone|iPad/i.test(ua)
          ? 'iOS'
          : /Android/i.test(ua)
            ? 'Android'
            : '';
  if (browser && os) return `${browser} · ${os}`;
  if (browser) return browser;
  return ua.length > 48 ? `${ua.slice(0, 48)}…` : ua;
}

export function SessionsPage() {
  const { t } = useLocale();
  const sessionsQuery = useSessionsQuery();
  const revokeOne = useRevokeSessionMutation();
  const revokeAll = useRevokeAllSessionsMutation();
  const sessions = sessionsQuery.data ?? [];
  const loading = sessionsQuery.isLoading;
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [pendingAction, setPendingAction] = React.useState<{ type: 'one'; familyId: string } | { type: 'all' } | null>(null);
  const acting = revokeOne.isPending || revokeAll.isPending;
  const error = actionError ?? (sessionsQuery.isError ? t('auth.sessions.loadError', undefined, 'Failed to load sessions') : null);

  const confirmAction = async () => {
    if (!pendingAction) {
      return;
    }
    setActionError(null);
    try {
      if (pendingAction.type === 'one') {
        await revokeOne.mutateAsync(pendingAction.familyId);
      } else {
        await revokeAll.mutateAsync();
      }
      setPendingAction(null);
    } catch {
      setActionError(
        pendingAction.type === 'one'
          ? t('auth.sessions.revokeError', undefined, 'Failed to revoke session')
          : t('auth.sessions.revokeAllError', undefined, 'Failed to sign out all devices'),
      );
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

      {loading && <UISkeletonList rows={4} avatar="circle" trailing="action" />}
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
                    <UITooltip title={session.userAgent || undefined}>
                      <span tabIndex={0}>{formatSessionDevice(session.userAgent)}</span>
                    </UITooltip>
                    {session.isCurrent && (
                      <UIStatusMark tone="success" label={t('auth.sessions.current', undefined, 'Current')} />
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
