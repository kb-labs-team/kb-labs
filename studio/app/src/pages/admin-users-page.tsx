/**
 * @module @kb-labs/studio-app/pages/admin-users-page
 *
 * Admin users management page (ADR-0020, Phase 2.8).
 * Requires USERS_READ permission to view; USERS_WRITE to disable/enable.
 *
 * All mutations use the shared authClient which injects CSRF headers automatically.
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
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
  const { t } = useLocale();
  const [users, setUsers] = React.useState<UserRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [resetMessage, setResetMessage] = React.useState<string | null>(null);
  const [disableTarget, setDisableTarget] = React.useState<UserRecord | null>(null);
  const [disabling, setDisabling] = React.useState(false);

  const loadUsers = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await authClient.fetch<UsersResponse>('/auth/users');
      setUsers(data.users);
    } catch {
      setError(t('admin.users.loadError', undefined, 'Failed to load users'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => { void loadUsers(); }, [loadUsers]);

  const handleToggle = async (user: UserRecord) => {
    const action = user.status === 'active' ? 'disable' : 'enable';
    try {
      await authClient.fetch<unknown>(`/auth/users/${user.userId}/${action}`, { method: 'POST' });
      await loadUsers();
    } catch {
      setError(
        action === 'disable'
          ? t('admin.users.disableError', undefined, 'Failed to disable user')
          : t('admin.users.enableError', undefined, 'Failed to enable user'),
      );
    }
  };

  const confirmDisable = async () => {
    if (!disableTarget) {
      return;
    }
    setDisabling(true);
    try {
      await handleToggle(disableTarget);
      setDisableTarget(null);
    } finally {
      setDisabling(false);
    }
  };

  const handleResetLink = async (user: UserRecord) => {
    setError(null);
    setResetMessage(null);
    try {
      const result = await authClient.fetch<{ resetUrl: string; expiresAt: number }>(`/auth/users/${user.userId}/password-reset-link`, { method: 'POST' });
      await navigator.clipboard.writeText(result.resetUrl);
      setResetMessage(
        t('admin.users.resetLinkCopied', { email: user.email }, '24-hour password reset link for {email} copied to clipboard.'),
      );
    } catch {
      setError(
        t('admin.users.resetLinkError', { email: user.email }, 'Could not create a password reset link for {email}.'),
      );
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
      setError(
        t(
          'admin.users.roleChangeError',
          { email: user.email },
          "Could not change {email}'s role. The last active administrator must remain an admin.",
        ),
      );
    }
  };

  const roleOptions = [
    { value: 'admin', label: t('admin.users.roleAdmin', undefined, 'Admin') },
    { value: 'member', label: t('admin.users.roleMember', undefined, 'Member') },
  ];

  const statusLabel = (status: UserRecord['status']) =>
    status === 'active'
      ? t('admin.users.status.active', undefined, 'active')
      : status === 'pending'
        ? t('admin.users.status.pending', undefined, 'pending')
        : t('admin.users.status.disabled', undefined, 'disabled');

  return (
    <UIPage>
      <UIPageHeader title={t('admin.users.title', undefined, 'Users')} />

      {loading && <UISkeleton active lines={4} />}
      {error && <div className={styles.formError}><UIAlert variant="error" message={error} showIcon /></div>}
      {resetMessage && (
        <div role="status" className={styles.statusMessage}>
          <UIAlert variant="success" message={resetMessage} showIcon />
        </div>
      )}

      {!loading && (
        <UITable<UserRecord>
          ariaLabel={t('admin.users.tableAriaLabel', undefined, 'Tenant users')}
          dataSource={users}
          rowKey="userId"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(user) => (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{user.email}</span>
                <UIStatusMark
                  tone={user.status === 'active' ? 'success' : user.status === 'pending' ? 'warning' : 'default'}
                  label={statusLabel(user.status)}
                  muted={user.status === 'disabled'}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <UISelect
                  aria-label={t('admin.users.roleFor', { email: user.email }, 'Role for {email}')}
                  value={user.role}
                  style={{ minWidth: 112 }}
                  options={roleOptions}
                  onChange={value => {
                    if (value === 'admin' || value === 'member') { void handleRoleChange(user, value); }
                  }}
                />
                <UIButton
                  size="small"
                  danger={user.status === 'active'}
                  onClick={() => user.status === 'active' ? setDisableTarget(user) : void handleToggle(user)}
                >
                  {user.status === 'active'
                    ? t('admin.users.disable', undefined, 'Disable')
                    : t('admin.users.enable', undefined, 'Enable')}
                </UIButton>
                <UIButton size="small" onClick={() => void handleResetLink(user)}>
                  {t('admin.users.copyResetLink', undefined, 'Copy reset link')}
                </UIButton>
              </div>
            </div>
          )}
          columns={[
            { key: 'email', title: t('admin.users.colEmail', undefined, 'Email'), dataIndex: 'email' },
            {
              key: 'role',
              title: t('admin.users.colRole', undefined, 'Role'),
              dataIndex: 'role',
              render: (_value, user) => (
                <UISelect
                  aria-label={t('admin.users.roleFor', { email: user.email }, 'Role for {email}')}
                  value={user.role}
                  options={roleOptions}
                  onChange={value => {
                    if (value === 'admin' || value === 'member') { void handleRoleChange(user, value); }
                  }}
                />
              ),
            },
            {
              key: 'status',
              title: t('admin.users.colStatus', undefined, 'Status'),
              dataIndex: 'status',
              render: (_value, user) => (
                <UIStatusMark
                  tone={user.status === 'active' ? 'success' : user.status === 'pending' ? 'warning' : 'default'}
                  label={statusLabel(user.status)}
                  muted={user.status === 'disabled'}
                />
              ),
            },
            {
              key: 'actions',
              title: t('admin.users.colActions', undefined, 'Actions'),
              render: (_value, user) => (
                <UISpace size="small" wrap>
                  <UIButton
                    size="small"
                    danger={user.status === 'active'}
                    onClick={() => user.status === 'active' ? setDisableTarget(user) : void handleToggle(user)}
                  >
                    {user.status === 'active'
                      ? t('admin.users.disable', undefined, 'Disable')
                      : t('admin.users.enable', undefined, 'Enable')}
                  </UIButton>
                  <UIButton size="small" onClick={() => void handleResetLink(user)}>
                    {t('admin.users.copyResetLink', undefined, 'Copy reset link')}
                  </UIButton>
                </UISpace>
              ),
            },
          ]}
        />
      )}
      <div className={styles.embeddedSection}>
        <AdminInvitesPage embedded />
      </div>
      <UIConfirmModal
        open={disableTarget !== null}
        title={disableTarget
          ? t('admin.users.confirmDisableTitle', { email: disableTarget.email }, 'Disable {email}?')
          : t('admin.users.confirmDisableFallbackTitle', undefined, 'Disable user?')}
        description={t('admin.users.confirmDisableDescription', undefined, 'This user will lose access until re-enabled.')}
        confirmLabel={t('admin.users.disable', undefined, 'Disable')}
        danger
        loading={disabling}
        onCancel={() => setDisableTarget(null)}
        onConfirm={confirmDisable}
      />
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
