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
  UIEmptyState,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UITable,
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

  const handleRevoke = async (inviteId: string) => {
    try {
      await authClient.fetch<unknown>(`/auth/invites/${inviteId}/revoke`, { method: 'POST' });
      await loadInvites();
    } catch {
      setError('Failed to revoke invite');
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
              render: (_value, invite) => new Date(invite.expiresAt).toLocaleDateString(),
            },
            {
              key: 'actions',
              title: 'Actions',
              render: (_value, invite) => invite.status === 'active' ? (
                <UIButton size="small" danger onClick={() => void handleRevoke(invite.inviteId)}>Revoke</UIButton>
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
