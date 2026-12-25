/**
 * @module @kb-labs/studio-app/pages/admin-invites-page
 *
 * Admin invites management page (ADR-0020, evolved in ADR-0063 §2.2 for
 * passwordless SSO invites `authMode: 'sso-only'`, `S-399.1`).
 */

import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIEmptyState,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITable,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '@/auth/auth-provider';
import { RequirePermission } from '@/auth/guards';
import { getStudioAccess } from '@/auth/studio-access';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

export type InviteAuthMode = 'password' | 'sso-only' | 'any';

interface InviteRecord {
  inviteId: string;
  email: string;
  groupId?: 'tenant-admin' | 'tenant-member' | string;
  orgRoleIds?: string[];
  authMode?: InviteAuthMode;
  status: 'active' | 'used' | 'revoked';
  expiresAt: number;
}

interface InvitesResponse {
  invites: InviteRecord[];
}

function InvitesList() {
  const { t } = useLocale();
  const [invites, setInvites] = React.useState<InviteRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [email, setEmail] = React.useState('');
  const [role, setRole] = React.useState<'member' | 'admin'>('member');
  const [authMode, setAuthMode] = React.useState<InviteAuthMode>('password');
  const [creating, setCreating] = React.useState(false);
  const [copyMessage, setCopyMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = React.useState<InviteRecord | null>(null);
  const [revoking, setRevoking] = React.useState(false);

  const loadInvites = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await authClient.fetch<InvitesResponse>('/auth/invites');
      setInvites(data.invites);
    } catch {
      setError(t('admin.invites.loadError', undefined, 'Failed to load invites'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  React.useEffect(() => {
    void loadInvites();
  }, [loadInvites]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setCopyMessage(null);
    try {
      // Preserve exact `{ email, role }` payload when using default password mode
      // for 100% compatibility with legacy invite endpoints & tests, while sending
      // `authMode` when passwordless SSO (`sso-only`) or hybrid (`any`) is chosen (S-399.1).
      const payload =
        authMode === 'password'
          ? { email, role }
          : { email, role, authMode };

      const data = await authClient.fetch<{ activationUrl?: string }>('/auth/invites', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (data?.activationUrl) {
        await navigator.clipboard.writeText(data.activationUrl);
        setCopyMessage(t('admin.invites.copied', undefined, 'Activation URL copied to clipboard!'));
      } else {
        setCopyMessage(
          t(
            'admin.invites.ssoCreated',
            { email },
            'Passwordless SSO invite created for {email}.',
          ),
        );
      }
      setEmail('');
      await loadInvites();
    } catch (err: unknown) {
      const body = (err as { body?: { error?: string | { message?: string } } }).body;
      const errMsg =
        typeof body?.error === 'string'
          ? body.error
          : typeof body?.error?.message === 'string'
            ? body.error.message
            : t('admin.invites.createError', undefined, 'Failed to create invite');
      setError(errMsg);
    } finally {
      setCreating(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revokeTarget) {
      return;
    }
    setRevoking(true);
    try {
      await authClient.fetch<unknown>(`/auth/invites/${revokeTarget.inviteId}/revoke`, {
        method: 'POST',
      });
      setRevokeTarget(null);
      await loadInvites();
    } catch {
      setError(t('admin.invites.revokeError', undefined, 'Failed to revoke invite'));
    } finally {
      setRevoking(false);
    }
  };

  const formatInviteStatus = (invite: InviteRecord) => {
    const roleLabel = invite.orgRoleIds && invite.orgRoleIds.length > 0
      ? invite.orgRoleIds.join(', ')
      : invite.groupId === 'tenant-admin'
        ? t('admin.invites.roleAdmin', undefined, 'Admin')
        : t('admin.invites.roleMember', undefined, 'Member');
    const modePrefix = invite.authMode === 'sso-only' ? 'SSO · ' : '';
    const statusLabel = invite.status === 'active'
      ? t('admin.invites.status.active', undefined, 'active')
      : invite.status === 'used'
        ? t('admin.invites.status.used', undefined, 'used')
        : t('admin.invites.status.revoked', undefined, 'revoked');
    return `${modePrefix}${roleLabel} · ${statusLabel}`;
  };

  return (
    <>
      <UIPageHeader title={t('admin.invites.title', undefined, 'Invites')} />

      {/* Create invite form */}
      <form
        aria-label={t('admin.invites.formAriaLabel', undefined, 'create invite form')}
        onSubmit={(e) => { void handleCreate(e); }}
        className={styles.inviteForm}
        noValidate
      >
        <UIInput
          id="invite-email"
          type="email"
          placeholder={t('admin.invites.emailPlaceholder', undefined, 'Email address')}
          required
          value={email}
          onChange={setEmail}
          aria-label={t('admin.invites.emailAriaLabel', undefined, 'Invite email')}
          className={styles.inviteEmail}
        />
        <UISelect
          id="invite-role"
          aria-label={t('admin.invites.roleAriaLabel', undefined, 'Invite role')}
          value={role}
          options={[
            { value: 'member', label: t('admin.invites.roleMember', undefined, 'Member') },
            { value: 'admin', label: t('admin.invites.roleAdmin', undefined, 'Admin') },
          ]}
          onChange={value => { if (value === 'member' || value === 'admin') { setRole(value); } }}
          className={styles.inviteRole}
        />
        <UISelect
          id="invite-auth-mode"
          aria-label={t('admin.invites.authModeAriaLabel', undefined, 'Invite auth mode')}
          value={authMode}
          options={[
            { value: 'password', label: t('admin.invites.authModePassword', undefined, 'Password link') },
            { value: 'sso-only', label: t('admin.invites.authModeSsoOnly', undefined, 'SSO only (passwordless)') },
            { value: 'any', label: t('admin.invites.authModeAny', undefined, 'Password or SSO') },
          ]}
          onChange={(value) => {
            if (value === 'password' || value === 'sso-only' || value === 'any') {
              setAuthMode(value);
            }
          }}
          style={{ minWidth: 176 }}
        />
        <UIButton htmlType="submit" variant="primary" loading={creating} disabled={creating}>
          {creating
            ? t('admin.invites.inviting', undefined, 'Inviting…')
            : t('admin.invites.invite', undefined, 'Invite')}
        </UIButton>
      </form>

      {copyMessage && (
        <div role="status" className={styles.statusMessage}>
          <UIAlert variant="success" message={copyMessage} showIcon />
        </div>
      )}
      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" message={error} showIcon />
        </div>
      )}

      {loading && <UISkeleton active lines={4} />}

      {!loading && invites.length > 0 && (
        <UITable<InviteRecord>
          ariaLabel={t('admin.invites.tableAriaLabel', undefined, 'Tenant invites')}
          dataSource={invites}
          rowKey="inviteId"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(invite) => (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>
                  {invite.email}
                </span>
                <UIStatusMark
                  tone={invite.status === 'active' ? 'success' : invite.status === 'revoked' ? 'error' : 'default'}
                  label={formatInviteStatus(invite)}
                  muted={invite.status === 'used'}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                <span>{t('admin.invites.expires', undefined, 'Expires')} <UITimestamp value={invite.expiresAt} mode="compact" /></span>
                {invite.status === 'active' && (
                  <UIButton size="small" danger onClick={() => setRevokeTarget(invite)}>
                    {t('admin.invites.revoke', undefined, 'Revoke')}
                  </UIButton>
                )}
              </div>
            </div>
          )}
          columns={[
            { key: 'email', title: t('admin.invites.colEmail', undefined, 'Email'), dataIndex: 'email' },
            {
              key: 'status',
              title: t('admin.invites.colStatus', undefined, 'Status'),
              render: (_value, invite) => (
                <UIStatusMark
                  tone={invite.status === 'active' ? 'success' : invite.status === 'revoked' ? 'error' : 'default'}
                  label={formatInviteStatus(invite)}
                  muted={invite.status === 'used'}
                />
              ),
            },
            {
              key: 'expiresAt',
              title: t('admin.invites.colExpires', undefined, 'Expires'),
              render: (_value, invite) => <UITimestamp value={invite.expiresAt} mode="compact" />,
            },
            {
              key: 'actions',
              title: t('admin.invites.colActions', undefined, 'Actions'),
              render: (_value, invite) => invite.status === 'active' ? (
                <UIButton size="small" danger onClick={() => setRevokeTarget(invite)}>
                  {t('admin.invites.revoke', undefined, 'Revoke')}
                </UIButton>
              ) : null,
            },
          ]}
        />
      )}

      {!loading && invites.length === 0 && (
        <UIEmptyState
          title={t('admin.invites.emptyTitle', undefined, 'No pending invites')}
          description={t('admin.invites.emptyDescription', undefined, 'Send an invite above to give a teammate access.')}
        />
      )}

      <UIConfirmModal
        open={revokeTarget !== null}
        title={revokeTarget
          ? t('admin.invites.confirmRevokeTitle', { email: revokeTarget.email }, 'Revoke invite for {email}?')
          : t('admin.invites.confirmRevokeFallbackTitle', undefined, 'Revoke invite?')}
        description={t('admin.invites.confirmRevokeDescription', undefined, 'The activation link will immediately stop working.')}
        confirmLabel={t('admin.invites.revoke', undefined, 'Revoke')}
        danger
        loading={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevoke}
      />
    </>
  );
}

export function AdminInvitesPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (access.isMachine) {
    const isLocal = auth.status === 'authenticated' && (
      auth.user.namespaceId === 'local' || auth.user.accessMode === 'local'
    );
    const content = (
      <>
        <UIPageHeader
          title={t('admin.invites.title', undefined, 'Invites')}
          description={t(
            'admin.invites.description',
            undefined,
            'Send and manage invitations for new teammates joining your workspace.',
          )}
        />
        <section className={`${styles.panel} ${styles.noticePanel}`}>
          <div className={styles.noticeHeader}>
            <UIIcon name="lock" size="sm" />
            <h2 className={styles.noticeTitle}>
              {isLocal
                ? t('admin.invites.securedModeTitle', undefined, 'Secured mode required')
                : t('admin.invites.humanAccountTitle', undefined, 'Human account required')}
            </h2>
          </div>
          <p className={styles.noticeDescription}>
            {isLocal
              ? t(
                  'admin.invites.securedModeDescription',
                  undefined,
                  'Invitations issue one-time activation links or SSO access grants for new teammates. Secured mode is required to verify accounts and enforce sign-in policies.',
                )
              : t(
                  'admin.invites.humanAccountDescription',
                  undefined,
                  'Sign in with a human administrator account to create or revoke invitations.',
                )}
          </p>
        </section>
      </>
    );
    return embedded
      ? <section aria-label={t('admin.invites.ariaLabel', undefined, 'Invites')}>{content}</section>
      : <UIPage width="narrow">{content}</UIPage>;
  }

  return (
    <RequirePermission permission="invites:read">
      {embedded ? <section aria-label={t('admin.invites.ariaLabel', undefined, 'Invites')}><InvitesList /></section> : <UIPage><InvitesList /></UIPage>}
    </RequirePermission>
  );
}
