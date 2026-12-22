/**
 * @module @kb-labs/studio-app/pages/admin-invites-page
 *
 * Admin invites management page (ADR-0020, Phase 2.8).
 * Requires INVITES_READ to view; INVITES_WRITE to create/revoke.
 *
 * The invite activation URL is returned from the server and copied to clipboard.
 * No email is sent — the admin shares the link manually.
 *
 * All mutations use the shared authClient which injects CSRF headers automatically.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIEmptyState,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITable,
  UITimestamp,
} from '@kb-labs/studio-ui-kit';
import { RequirePermission } from '@/auth/guards';
import { authClient } from '../auth/shared-client.js';
import styles from './account-pages.module.css';

interface InviteRecord {
  inviteId: string;
  email: string;
  groupId: 'tenant-admin' | 'tenant-member';
  status: 'active' | 'used' | 'revoked';
  expiresAt: number;
}

interface InvitesResponse {
  invites: InviteRecord[];
}

function InvitesList() {
  const [invites, setInvites] = React.useState<InviteRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [email, setEmail] = React.useState('');
  const [role, setRole] = React.useState<'member' | 'admin'>('member');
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
      setError('Failed to load invites');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void loadInvites(); }, [loadInvites]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setCopyMessage(null);
    try {
      const data = await authClient.fetch<{ activationUrl: string }>('/auth/invites', {
        method: 'POST',
        body: JSON.stringify({ email, role }),
      });
      await navigator.clipboard.writeText(data.activationUrl);
      setCopyMessage('Activation URL copied to clipboard!');
      setEmail('');
      await loadInvites();
    } catch (err: unknown) {
      const body = (err as { body?: { error?: string } }).body;
      setError(body?.error ?? 'Failed to create invite');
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
      await authClient.fetch<unknown>(`/auth/invites/${revokeTarget.inviteId}/revoke`, { method: 'POST' });
      setRevokeTarget(null);
      await loadInvites();
    } catch {
      setError('Failed to revoke invite');
    } finally {
      setRevoking(false);
    }
  };

  return (
    <>
      <UIPageHeader title="Invites" />

      {/* Create invite form */}
      <form
        aria-label="create invite form"
        onSubmit={(e) => { void handleCreate(e); }}
        className={styles.inviteForm}
        noValidate
      >
        <UIInput
          id="invite-email"
          type="email"
          placeholder="Email address"
          required
          value={email}
          onChange={setEmail}
          aria-label="Invite email"
          className={styles.inviteEmail}
        />
        <UISelect
          id="invite-role"
          aria-label="Invite role"
          value={role}
          options={[{ value: 'member', label: 'Member' }, { value: 'admin', label: 'Admin' }]}
          onChange={value => { if (value === 'member' || value === 'admin') { setRole(value); } }}
          className={styles.inviteRole}
        />
        <UIButton htmlType="submit" variant="primary" loading={creating} disabled={creating}>
          {creating ? 'Inviting…' : 'Invite'}
        </UIButton>
      </form>

      {copyMessage && (
        <div role="status" className={styles.statusMessage}><UIAlert variant="success" message={copyMessage} showIcon /></div>
      )}
      {error && <div className={styles.formError}><UIAlert variant="error" message={error} showIcon /></div>}

      {loading && <UISkeleton active lines={4} />}

      {!loading && invites.length > 0 && (
        <UITable<InviteRecord>
          ariaLabel="Tenant invites"
          dataSource={invites}
          rowKey="inviteId"
          pagination={false}
          scroll={{ x: 'max-content' }}
          mobileCardRender={(invite) => (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>{invite.email}</span>
                <UIStatusMark
                  tone={invite.status === 'active' ? 'success' : invite.status === 'revoked' ? 'error' : 'default'}
                  label={`${invite.groupId === 'tenant-admin' ? 'Admin' : 'Member'} · ${invite.status}`}
                  muted={invite.status === 'used'}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                <span>Expires <UITimestamp value={invite.expiresAt} mode="compact" /></span>
                {invite.status === 'active' && (
                  <UIButton size="small" danger onClick={() => setRevokeTarget(invite)}>Revoke</UIButton>
                )}
              </div>
            </div>
          )}
          columns={[
            { key: 'email', title: 'Email', dataIndex: 'email' },
            {
              key: 'status',
              title: 'Status',
              render: (_value, invite) => (
                <UIStatusMark
                  tone={invite.status === 'active' ? 'success' : invite.status === 'revoked' ? 'error' : 'default'}
                  label={`${invite.groupId === 'tenant-admin' ? 'Admin' : 'Member'} · ${invite.status}`}
                  muted={invite.status === 'used'}
                />
              ),
            },
            {
              key: 'expiresAt',
              title: 'Expires',
              render: (_value, invite) => <UITimestamp value={invite.expiresAt} mode="compact" />,
            },
            {
              key: 'actions',
              title: 'Actions',
              render: (_value, invite) => invite.status === 'active' ? (
                <UIButton size="small" danger onClick={() => setRevokeTarget(invite)}>Revoke</UIButton>
              ) : null,
            },
          ]}
        />
      )}

      {!loading && invites.length === 0 && (
        <UIEmptyState
          title="No pending invites"
          description="Send an invite above to give a teammate access."
        />
      )}

      <UIConfirmModal
        open={revokeTarget !== null}
        title={revokeTarget ? `Revoke invite for ${revokeTarget.email}?` : 'Revoke invite?'}
        description="The activation link will immediately stop working."
        confirmLabel="Revoke"
        danger
        loading={revoking}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={confirmRevoke}
      />
    </>
  );
}

export function AdminInvitesPage({ embedded = false }: { embedded?: boolean }) {
  return (
    <RequirePermission permission="invites:read">
      {embedded ? <section aria-label="Invites"><InvitesList /></section> : <UIPage><InvitesList /></UIPage>}
    </RequirePermission>
  );
}
