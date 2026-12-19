/**
 * @module @kb-labs/studio-app/pages/sessions-page
 *
 * Active sessions management page (ADR-0020, Phase 2.6).
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UIStatusMark,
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
  const [sessions, setSessions] = React.useState<SessionFamily[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const loadSessions = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await authClient.fetch<SessionFamily[]>('/auth/sessions');
      setSessions(data);
    } catch {
      setError('Failed to load sessions');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  const handleRevoke = async (familyId: string) => {
    try {
      await authClient.fetch<unknown>(`/auth/sessions/${familyId}/revoke`, { method: 'POST' });
      await loadSessions();
    } catch {
      setError('Failed to revoke session');
    }
  };

  const handleRevokeAll = async () => {
    try {
      await authClient.fetch<unknown>('/auth/sessions/revoke-all', { method: 'POST' });
      await loadSessions();
    } catch {
      setError('Failed to sign out all devices');
    }
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title="Active Sessions"
        description="Manage your active sessions across devices."
      />
      <p className={styles.linkRow}>
        <Link to="/account/tokens">Manage API tokens</Link>
      </p>

      {loading && <UISkeleton active avatar lines={4} />}
      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" showIcon message={error} />
        </div>
      )}

      {!loading && sessions.length === 0 && !error && (
        <UIEmptyState
          title="No active sessions"
          description="Signed-in devices will appear here."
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
                    {session.isCurrent && <UIStatusMark tone="info" label="Current" />}
                  </div>
                  <div className={styles.sessionMeta}>
                    {session.ipFirst} · Last used {new Date(session.lastUsedAt).toLocaleString()}
                  </div>
                </div>

                {!session.isCurrent && (
                  <UIButton
                    size="small"
                    danger
                    onClick={() => void handleRevoke(session.familyId)}
                  >
                    Revoke
                  </UIButton>
                )}
              </li>
            ))}
          </ul>

          <UIButton
            danger
            onClick={() => void handleRevokeAll()}
          >
            Sign out all other devices
          </UIButton>
        </>
      )}
    </UIPage>
  );
}
