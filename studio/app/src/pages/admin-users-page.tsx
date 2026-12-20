/**
 * @module @kb-labs/studio-app/pages/admin-users-page
 *
 * Admin users management page (ADR-0020, Phase 2.8).
 * Requires USERS_READ permission to view; USERS_WRITE to disable/enable.
 *
 * All mutations use the shared authClient which injects CSRF headers automatically.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UISpace,
  UIStatusMark,
  UITable,
} from '@kb-labs/studio-ui-kit';
import { RequirePermission } from '@/auth/guards';
import { authClient } from '../auth/shared-client.js';
import { AdminInvitesPage } from './admin-invites-page.js';
import styles from './account-pages.module.css';

interface UserRecord {
  userId: string;
  email: string;
  tenantId: string;
  status: 'active' | 'disabled' | 'pending';
  role: 'admin' | 'member';
}

interface UsersResponse { users: UserRecord[]; }

function UsersList() {
  const [users, setUsers] = React.useState<UserRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [resetMessage, setResetMessage] = React.useState<string | null>(null);

  const loadUsers = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await authClient.fetch<UsersResponse>('/auth/users');
      setUsers(data.users);
    } catch {
      setError('Failed to load users');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void loadUsers(); }, [loadUsers]);

  const handleToggle = async (user: UserRecord) => {
    const action = user.status === 'active' ? 'disable' : 'enable';
    try {
      await authClient.fetch<unknown>(`/auth/users/${user.userId}/${action}`, { method: 'POST' });
      await loadUsers();
    } catch {
      setError(`Failed to ${action} user`);
    }
  };

  const handleResetLink = async (user: UserRecord) => {
    setError(null);
    setResetMessage(null);
    try {
      const result = await authClient.fetch<{ resetUrl: string; expiresAt: number }>(`/auth/users/${user.userId}/password-reset-link`, { method: 'POST' });
      await navigator.clipboard.writeText(result.resetUrl);
      setResetMessage(`24-hour password reset link for ${user.email} copied to clipboard.`);
    } catch {
      setError(`Could not create a password reset link for ${user.email}.`);
    }
  };

  const handleRoleChange = async (user: UserRecord, role: UserRecord['role']) => {
    setError(null);
    try {
      await authClient.fetch<{ ok: boolean }>(`/auth/users/${user.userId}/role`, {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      await loadUsers();
    } catch {
      setError(`Could not change ${user.email}'s role. The last active administrator must remain an admin.`);
    }
  };

  return (
    <UIPage>
      <UIPageHeader title="Users" />

      {loading && <UISkeleton active lines={4} />}
      {error && <div className={styles.formError}><UIAlert variant="error" message={error} showIcon /></div>}
      {resetMessage && (
        <div role="status" className={styles.statusMessage}>
          <UIAlert variant="success" message={resetMessage} showIcon />
        </div>
      )}

      {!loading && (
        <UITable<UserRecord>
          ariaLabel="Tenant users"
          dataSource={users}
          rowKey="userId"
          pagination={false}
          columns={[
            { key: 'email', title: 'Email', dataIndex: 'email' },
            {
              key: 'role',
              title: 'Role',
              dataIndex: 'role',
              render: (_value, user) => (
                <UISelect
                  aria-label={`Role for ${user.email}`}
                  value={user.role}
                  options={[{ value: 'admin', label: 'Admin' }, { value: 'member', label: 'Member' }]}
                  onChange={value => {
                    if (value === 'admin' || value === 'member') { void handleRoleChange(user, value); }
                  }}
                />
              ),
            },
            {
              key: 'status',
              title: 'Status',
              dataIndex: 'status',
              render: (_value, user) => (
                <UIStatusMark
                  tone={user.status === 'active' ? 'success' : user.status === 'pending' ? 'warning' : 'default'}
                  label={user.status}
                  muted={user.status === 'disabled'}
                />
              ),
            },
            {
              key: 'actions',
              title: 'Actions',
              render: (_value, user) => (
                <UISpace size="small" wrap>
                  <UIButton size="small" danger={user.status === 'active'} onClick={() => void handleToggle(user)}>
                    {user.status === 'active' ? 'Disable' : 'Enable'}
                  </UIButton>
                  <UIButton size="small" onClick={() => void handleResetLink(user)}>Copy reset link</UIButton>
                </UISpace>
              ),
            },
          ]}
        />
      )}
      <div className={styles.embeddedSection}>
        <AdminInvitesPage embedded />
      </div>
    </UIPage>
  );
}

export function AdminUsersPage() {
  return (
    <RequirePermission permission="users:read">
      <UsersList />
    </RequirePermission>
  );
}
