/**
 * @module @kb-labs/studio-app/pages/admin-users-page
 *
 * Admin users management page (ADR-0020, upgraded in ADR-0063 §2–§3 for
 * non-removable `Owner` protection `S-400.1`, multi-role org bindings,
 * external identity provider provenance, and `email_collision` warnings `S-399.9`).
 */

import * as React from 'react';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeletonTable,
  UISpace,
  UIStatusMark,
  UITable,
  UITabs,
  UITag,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { Link, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/auth/auth-provider';
import { RequirePermission } from '@/auth/guards';
import { getStudioAccess } from '@/auth/studio-access';
import {
  authQueryKeys,
  useAdminAuthProvidersQuery,
  useAdminRolesQuery,
  useAdminUsersQuery,
} from '@/auth/use-auth-queries.js';
import { authClient } from '../auth/shared-client.js';
import { AdminInvitesPage } from './admin-invites-page.js';
import type { RoleRecord } from './admin-roles-page.js';
import { PLATFORM_ADMIN_PATHS } from '../modules/admin/platform-paths.js';
import styles from './account-pages.module.css';

export interface UserIdentitySummary {
  identityId?: string;
  providerId: string;
  providerNamespaceId?: string;
  externalId?: string;
  externalEmail?: string;
  conflictStatus?: 'none' | 'email_collision';
}

export interface UserRoleAssignment {
  roleId: string;
  slug?: string;
  title?: string;
  originType?: 'system' | 'manual' | 'idp-sync';
}

export interface UserRoleBindingSummary {
  roleId: string;
  originType: 'system' | 'manual' | 'idp-sync';
  originRef?: string;
}

export interface UserRecord {
  userId: string;
  email: string;
  username?: string;
  displayName?: string;
  tenantId: string;
  status: 'active' | 'disabled' | 'pending';
  role?: 'admin' | 'member';
  isOwner?: boolean;
  roles?: ReadonlyArray<string | UserRoleAssignment>;
  roleBindings?: readonly UserRoleBindingSummary[];
  manualRoleIds?: readonly string[];
  identities?: readonly UserIdentitySummary[];
  conflictStatus?: 'none' | 'email_collision';
  quotaOverride?: boolean;
  quotaExhausted?: boolean;
  quotaSummary?: {
    hasOverride?: boolean;
    health?: 'healthy' | 'approaching' | 'exhausted';
  };
}

interface UsersResponse {
  users: UserRecord[];
}

function normalizeUserRoleIds(roles: UserRecord['roles']): string[] {
  if (!Array.isArray(roles)) {
    return [];
  }
  return roles.map((entry) => (typeof entry === 'string' ? entry : entry.slug ?? entry.roleId));
}

function getManualRoleIds(user: UserRecord): string[] {
  if (Array.isArray(user.manualRoleIds)) {
    return [...user.manualRoleIds];
  }
  if (Array.isArray(user.roleBindings)) {
    return user.roleBindings
      .filter((binding) => binding.originType === 'manual')
      .map((binding) => binding.roleId);
  }
  return (user.roles ?? []).flatMap((entry) => {
    if (typeof entry === 'string') {
      return [];
    }
    if (entry.originType === 'idp-sync' || entry.originType === 'system') {
      return [];
    }
    return [entry.roleId];
  });
}

function hasEmailCollision(user: UserRecord): boolean {
  if (user.conflictStatus === 'email_collision') {
    return true;
  }
  return Boolean(user.identities?.some((id) => id.conflictStatus === 'email_collision'));
}

function deriveBaseRole(user: UserRecord): 'admin' | 'member' {
  if (user.role === 'admin' || user.role === 'member') {
    return user.role;
  }
  if (user.isOwner) {
    return 'admin';
  }
  const roleIds = normalizeUserRoleIds(user.roles);
  if (
    roleIds.includes('system:owner') ||
    roleIds.includes('org-admin') ||
    roleIds.includes('tenant-admin')
  ) {
    return 'admin';
  }
  return 'member';
}

function UsersList() {
  const auth = useAuth();
  const { locale, t } = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const callerIsOwner = auth.permissions.has(WILDCARD_PERMISSION);
  const access = getStudioAccess(auth);
  const activeTab = searchParams.get('tab') === 'invites' ? 'invites' : 'members';

  const usersQuery = useAdminUsersQuery<UserRecord>();
  const rolesQuery = useAdminRolesQuery<RoleRecord>();
  const providersQuery = useAdminAuthProvidersQuery(Boolean(access.canViewAuthProviders));
  const users = usersQuery.data ?? [];
  const providerDisplayById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providersQuery.data?.providers ?? []) {
      map.set(p.id, p.displayName);
    }
    return map;
  }, [providersQuery.data]);
  const orgRoles = React.useMemo(
    () => (rolesQuery.data ?? []).filter((r) => r.scope === 'organization'),
    [rolesQuery.data],
  );
  const roleTitleById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rolesQuery.data ?? []) {
      map.set(r.roleId, r.title || r.slug || r.roleId);
      if (r.slug) {
        map.set(r.slug, r.title || r.slug);
      }
    }
    return map;
  }, [rolesQuery.data]);
  const loading = usersQuery.isLoading;
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [resetMessage, setResetMessage] = React.useState<string | null>(null);
  const [disableTarget, setDisableTarget] = React.useState<UserRecord | null>(null);
  const [disabling, setDisabling] = React.useState(false);
  const error = actionError ?? (usersQuery.isError ? t('admin.users.loadError', undefined, 'Failed to load users') : null);
  const setError = setActionError;

  const loadUsers = React.useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: authQueryKeys.users() });
  }, [queryClient]);

  const handleToggle = async (user: UserRecord) => {
    if (user.isOwner) {
      return;
    }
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
    if (user.isOwner && !callerIsOwner) {
      return;
    }
    setError(null);
    setResetMessage(null);
    let result: { resetUrl: string; expiresAt: number };
    try {
      result = await authClient.fetch<{ resetUrl: string; expiresAt: number }>(
        `/auth/users/${user.userId}/password-reset-link`,
        { method: 'POST' },
      );
    } catch {
      setError(
        t('admin.users.resetLinkError', { email: user.email }, 'Could not create a password reset link for {email}.'),
      );
      return;
    }

    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(result.resetUrl);
      setResetMessage(
        t('admin.users.resetLinkCopied', { email: user.email }, '24-hour password reset link for {email} copied to clipboard.'),
      );
    } catch {
      setResetMessage(
        t(
          'admin.users.resetLinkCreated',
          { email: user.email, url: result.resetUrl },
          '24-hour password reset link for {email}: {url}',
        ),
      );
    }
  };

  const handleRoleChange = async (user: UserRecord, role: 'admin' | 'member') => {
    if (user.isOwner) {
      return;
    }
    setError(null);
    try {
      const targetRoleId = role === 'admin' ? 'org-admin' : 'org-member';
      const baseRoleIds = new Set(['org-admin', 'org-member', 'system:owner']);
      const preservedCustomRoleIds = getManualRoleIds(user).filter(
        (roleId) => !baseRoleIds.has(roleId),
      );
      const roleIds = [...new Set([targetRoleId, ...preservedCustomRoleIds])];
      await authClient.fetch<{ ok: boolean }>(`/auth/users/${encodeURIComponent(user.userId)}/roles`, {
        method: 'PUT',
        body: JSON.stringify({ roleIds }),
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

  const handleMultiRolesChange = async (user: UserRecord, roleIds: string[]) => {
    if (user.isOwner) {
      return;
    }
    setError(null);
    try {
      await authClient.fetch<unknown>(`/auth/users/${encodeURIComponent(user.userId)}/roles`, {
        method: 'PUT',
        body: JSON.stringify({ roleIds }),
      });
      await loadUsers();
    } catch {
      setError(
        t(
          'admin.users.multiRoleError',
          { email: user.email },
          'Could not update organization roles for {email}.',
        ),
      );
    }
  };

  const showExtendedIdentityColumn = React.useMemo(
    () =>
      users.some(
        (u) =>
          Boolean(u.isOwner) ||
          Boolean(u.identities && u.identities.length > 0) ||
          hasEmailCollision(u) ||
          Boolean(u.roles && u.roles.length > 0),
      ),
    [users],
  );

  const assignableOrgRoleOptions = React.useMemo(
    () =>
      orgRoles
        .filter((r) => r.slug !== 'system:owner' && r.roleId !== 'system:owner')
        .map((r) => ({ value: r.roleId, label: r.title })),
    [orgRoles],
  );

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

  const renderIdentityBadges = (user: UserRecord) => {
    const isOwner = Boolean(user.isOwner);
    const collision = hasEmailCollision(user);
    const roleEntries: ReadonlyArray<string | UserRoleAssignment | UserRoleBindingSummary> =
      user.roleBindings ?? user.roles ?? [];

    const seenRoleBadges = new Set<string>();
    const dedupedRoleTags: Array<{ key: string; label: string; isSynced: boolean }> = [];
    for (const entry of roleEntries) {
      const rawId =
        typeof entry === 'string'
          ? entry
          : entry.roleId || ('slug' in entry && entry.slug ? entry.slug : '');
      const isSynced = typeof entry !== 'string' && entry.originType === 'idp-sync';
      const originKey = typeof entry !== 'string' && entry.originType ? entry.originType : 'manual';
      if (
        isOwner &&
        (rawId === 'system:owner' || rawId === 'Owner' || rawId === 'org-admin')
      ) {
        continue;
      }
      // Manual built-in base roles (`org-member`, `org-admin`) are already shown in the Role column;
      // keep `idp-sync` grants and custom organization roles visible as explicit provenance badges.
      if (!isSynced && (rawId === 'org-member' || rawId === 'org-admin' || rawId === 'tenant-member' || rawId === 'tenant-admin')) {
        continue;
      }
      const dedupKey = `${originKey}:${rawId}`;
      if (seenRoleBadges.has(dedupKey)) {
        continue;
      }
      seenRoleBadges.add(dedupKey);
      const humanLabel =
        (typeof entry !== 'string' && 'title' in entry && entry.title) ||
        roleTitleById.get(rawId) ||
        (typeof entry !== 'string' && 'slug' in entry && entry.slug) ||
        rawId;
      dedupedRoleTags.push({ key: dedupKey, label: humanLabel, isSynced });
    }

    return (
      <UISpace size="small" wrap>
        {isOwner && (
          <UITag variant="neutral" data-testid={`owner-badge-${user.userId}`}>
            <UIIcon name="lock" /> {t('admin.users.ownerBadge', undefined, 'Owner')}
          </UITag>
        )}
        {dedupedRoleTags.map((tag) => (
          <UITag key={tag.key} variant={tag.isSynced ? 'info' : 'neutral'}>
            {tag.label}
            {tag.isSynced ? ` ${t('admin.users.idpSuffix', undefined, '(IdP)')}` : ''}
          </UITag>
        ))}
        {(user.identities ?? [])
          .filter((identity) => identity.providerId !== 'email-password' || identity.conflictStatus === 'email_collision')
          .map((identity) => (
          <UITag
            key={`${identity.providerNamespaceId ?? identity.providerId}:${identity.externalId ?? ''}`}
            variant="default"
          >
            {providerDisplayById.get(identity.providerId) ?? identity.providerId}
          </UITag>
        ))}
        {collision && (
          <UITag variant="warning" data-testid={`email-collision-${user.userId}`}>
            <UIIcon name="alert-triangle" /> {t('admin.users.emailCollision', undefined, 'Email collision')}
          </UITag>
        )}
        {(user.quotaOverride || user.quotaSummary?.hasOverride) && (
          <Link to={`${PLATFORM_ADMIN_PATHS.QUOTAS}?scope=user&scopeId=${encodeURIComponent(user.userId)}`} className={styles.quotaTagLink}>
            <UITag variant="default">
              {t('admin.users.quotaOverrideBadge', undefined, 'Quota override')}
            </UITag>
          </Link>
        )}
        {(user.quotaExhausted || user.quotaSummary?.health === 'exhausted') && (
          <Link to={`${PLATFORM_ADMIN_PATHS.QUOTAS}?scope=user&scopeId=${encodeURIComponent(user.userId)}`} className={styles.quotaTagLink}>
            <UITag variant="error">
              {t('admin.users.quotaExhaustedBadge', undefined, 'Exhausted')}
            </UITag>
          </Link>
        )}
      </UISpace>
    );
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('admin.users.peopleTitle', undefined, 'People')}
        description={t('admin.users.peopleDescription', undefined, 'Manage team members, roles, and pending invitations.')}
        tabs={
          access.canViewInvites ? (
            <UITabs
              activeKey={activeTab}
              onChange={(key) => {
                if (key === 'invites') {
                  void queryClient.invalidateQueries({ queryKey: authQueryKeys.invites() });
                  setSearchParams({ tab: 'invites' });
                } else {
                  void queryClient.invalidateQueries({ queryKey: authQueryKeys.users() });
                  setSearchParams({});
                }
              }}
              items={[
                { key: 'members', label: t('admin.users.tabMembers', undefined, 'Members'), children: null },
                { key: 'invites', label: t('admin.users.tabInvites', undefined, 'Invites'), children: null },
              ]}
            />
          ) : undefined
        }
      />
      <div className={styles.tabPanel}>
      {activeTab === 'invites' && access.canViewInvites ? (
        <AdminInvitesPage embedded />
      ) : (
        <>

      {loading && <UISkeletonTable columns={['2fr', '120px', '110px', '110px']} rows={5} />}
      {error && (
        <div className={styles.formError}>
          <UIAlert variant="error" message={error} showIcon />
        </div>
      )}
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
          mobileCardRender={(user) => {
            const isOwner = Boolean(user.isOwner);
            const baseRole = deriveBaseRole(user);
            const userLabel = user.email || user.username || user.userId;
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontWeight: 500, color: 'var(--text-primary)', overflowWrap: 'anywhere' }}>
                    {userLabel}
                  </span>
                  <UIStatusMark
                    tone={
                      user.status === 'active'
                        ? 'success'
                        : user.status === 'pending'
                          ? 'warning'
                          : 'default'
                    }
                    label={statusLabel(user.status)}
                    muted={user.status === 'disabled'}
                  />
                </div>
                {(Boolean(user.quotaOverride) ||
                  Boolean(user.quotaExhausted) ||
                  Boolean(user.quotaSummary?.hasOverride) ||
                  user.quotaSummary?.health === 'exhausted' ||
                  (showExtendedIdentityColumn && (
                    Boolean(user.isOwner) ||
                    hasEmailCollision(user) ||
                    (user.identities ?? []).some((i) => i.providerId !== 'email-password' || i.conflictStatus === 'email_collision') ||
                    (user.roleBindings ?? []).some((b) => b.originType === 'idp-sync') ||
                    (user.roles ?? []).some((r) => typeof r !== 'string' && r.originType === 'idp-sync')
                  ))) && <div>{renderIdentityBadges(user)}</div>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <UISelect
                    aria-label={t('admin.users.roleFor', { email: userLabel }, 'Role for {email}')}
                    value={baseRole}
                    disabled={isOwner}
                    style={{ minWidth: 112 }}
                    options={roleOptions}
                    onChange={(value) => {
                      if (value === 'admin' || value === 'member') {
                        void handleRoleChange(user, value);
                      }
                    }}
                  />
                  <UITooltip
                    title={
                      isOwner
                        ? t('admin.users.ownerCannotDisable', undefined, 'Owner account cannot be disabled')
                        : undefined
                    }
                  >
                    <span>
                      <UIButton
                        size="small"
                        danger={user.status === 'active'}
                        disabled={isOwner}
                        onClick={() =>
                          user.status === 'active' ? setDisableTarget(user) : void handleToggle(user)
                        }
                      >
                        {user.status === 'active'
                          ? t('admin.users.disable', undefined, 'Disable')
                          : t('admin.users.enable', undefined, 'Enable')}
                      </UIButton>
                    </span>
                  </UITooltip>
                  {(() => {
                    const isSelf = auth.status === 'authenticated' && auth.user.userId === user.userId;
                    const resetDisabled = isOwner || isSelf;
                    const resetTip = isOwner
                      ? t('admin.users.ownerPasswordTip', undefined, 'Owner changes password in Settings → Password')
                      : isSelf
                        ? t('admin.users.selfPasswordTip', undefined, 'Use Settings → Password to change your own password')
                        : undefined;
                    return (
                      <UITooltip title={resetTip}>
                        <span>
                          <UIButton
                            size="small"
                            disabled={resetDisabled}
                            onClick={() => void handleResetLink(user)}
                          >
                            {t('admin.users.copyResetLink', undefined, 'Copy reset link')}
                          </UIButton>
                        </span>
                      </UITooltip>
                    );
                  })()}
                </div>
              </div>
            );
          }}
          columns={[
            {
              key: 'email',
              title: t('admin.users.colEmail', undefined, 'Email'),
              dataIndex: 'email',
              render: (_value, user) => {
                const hasSyncedRole =
                  (user.roleBindings ?? []).some((b) => b.originType === 'idp-sync') ||
                  (user.roles ?? []).some((r) => typeof r !== 'string' && r.originType === 'idp-sync');
                const hasQuotaBadge =
                  Boolean(user.quotaOverride) ||
                  Boolean(user.quotaExhausted) ||
                  Boolean(user.quotaSummary?.hasOverride) ||
                  user.quotaSummary?.health === 'exhausted';
                const showBadges = hasQuotaBadge || (showExtendedIdentityColumn && (
                  Boolean(user.isOwner) ||
                  hasEmailCollision(user) ||
                  (Array.isArray(user.identities) && user.identities.length > 0) ||
                  hasSyncedRole
                ));
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{user.email}</span>
                    {showBadges && <div>{renderIdentityBadges(user)}</div>}
                  </div>
                );
              },
            },
            {
              key: 'role',
              title: t('admin.users.colRole', undefined, 'Role'),
              dataIndex: 'role',
              render: (_value, user) => {
                const isOwner = Boolean(user.isOwner);
                const baseRole = deriveBaseRole(user);
                const userLabel = user.email || user.username || user.userId;
                const currentRoleIds = getManualRoleIds(user);
                return (
                  <UISpace size="small" wrap>
                    <UISelect
                      aria-label={t('admin.users.roleFor', { email: userLabel }, 'Role for {email}')}
                      value={baseRole}
                      disabled={isOwner}
                      options={roleOptions}
                      style={{ minWidth: 144 }}
                      onChange={(value) => {
                        if (value === 'admin' || value === 'member') {
                          void handleRoleChange(user, value);
                        }
                      }}
                    />
                    {assignableOrgRoleOptions.length > 0 && !isOwner && currentRoleIds.length > 1 && (
                      <UISelect
                        mode="multiple"
                        aria-label={t(
                          'admin.users.orgRolesFor',
                          { email: userLabel },
                          'Organization roles for {email}',
                        )}
                        placeholder={t('admin.users.assignOrgRoles', undefined, 'Assign org roles')}
                        value={currentRoleIds}
                        options={assignableOrgRoleOptions}
                        style={{ minWidth: 180 }}
                        onChange={(vals) => {
                          if (Array.isArray(vals)) {
                            void handleMultiRolesChange(
                              user,
                              vals.map((v) => String(v)),
                            );
                          }
                        }}
                      />
                    )}
                  </UISpace>
                );
              },
            },
            {
              key: 'status',
              title: t('admin.users.colStatus', undefined, 'Status'),
              dataIndex: 'status',
              width: 130,
              render: (_value, user) => (
                <UIStatusMark
                  tone={
                    user.status === 'active'
                      ? 'success'
                      : user.status === 'pending'
                        ? 'warning'
                        : 'default'
                  }
                  label={statusLabel(user.status)}
                  muted={user.status === 'disabled'}
                />
              ),
            },
            {
              key: 'actions',
              title: t('admin.users.colActions', undefined, 'Actions'),
              width: 310,
              align: 'right',
              render: (_value, user) => {
                const isOwner = Boolean(user.isOwner);
                const isSelf = auth.status === 'authenticated' && auth.user.userId === user.userId;
                const resetDisabled = isOwner || isSelf;
                const resetTip = isOwner
                  ? t('admin.users.ownerPasswordTip', undefined, 'Owner changes password in Settings → Password')
                  : isSelf
                    ? t('admin.users.selfPasswordTip', undefined, 'Use Settings → Password to change your own password')
                    : undefined;
                const disableTip = isOwner
                  ? t('admin.users.ownerCannotDisable', undefined, 'Owner account cannot be disabled')
                  : undefined;
                return (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                      gap: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <UITooltip title={resetTip}>
                      <span style={{ display: 'inline-flex' }}>
                        <UIButton
                          size="small"
                          variant="text"
                          disabled={resetDisabled}
                          onClick={() => void handleResetLink(user)}
                        >
                          {t('admin.users.copyResetLink', undefined, 'Copy reset link')}
                        </UIButton>
                      </span>
                    </UITooltip>
                    <UITooltip title={disableTip}>
                      <span style={{ display: 'inline-flex' }}>
                        <UIButton
                          size="small"
                          variant="text"
                          danger={user.status === 'active'}
                          disabled={isOwner}
                          onClick={() =>
                            user.status === 'active' ? setDisableTarget(user) : void handleToggle(user)
                          }
                        >
                          {user.status === 'active'
                            ? t('admin.users.disable', undefined, 'Disable')
                            : t('admin.users.enable', undefined, 'Enable')}
                        </UIButton>
                      </span>
                    </UITooltip>
                  </div>
                );
              },
            },
          ]}
        />
      )}
        </>
      )}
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
      </div>
    </UIPage>
  );
}

export function AdminUsersPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);

  if (access.isMachine) {
    const isLocal = auth.status === 'authenticated' && (
      auth.user.namespaceId === 'local' || auth.user.accessMode === 'local'
    );
    return (
      <UIPage width="narrow">
        <UIPageHeader
          title={t('admin.users.title', undefined, 'Users')}
          description={t(
            'admin.users.description',
            undefined,
            'Manage workspace members, assign roles, and control account access.',
          )}
        />
        <section className={`${styles.panel} ${styles.noticePanel}`}>
          <div className={styles.noticeHeader}>
            <UIIcon name="lock" size="sm" />
            <h2 className={styles.noticeTitle}>
              {isLocal
                ? t('admin.users.securedModeTitle', undefined, 'Secured mode required')
                : t('admin.users.humanAccountTitle', undefined, 'Human account required')}
            </h2>
          </div>
          <p className={styles.noticeDescription}>
            {isLocal
              ? t(
                  'admin.users.securedModeDescription',
                  undefined,
                  'User management controls member accounts, role assignments, and password resets. Secured mode is required because local mode runs with a single operator session without individual user accounts.',
                )
              : t(
                  'admin.users.humanAccountDescription',
                  undefined,
                  'Sign in with a human administrator account to manage users and their roles.',
                )}
          </p>
          <Link to="/admin/platform/overview" className={styles.noticeBackLink}>
            {t('admin.common.backToOverview', undefined, 'Back to overview')}
          </Link>
        </section>
      </UIPage>
    );
  }

  return (
    <RequirePermission permission="users:read">
      <UsersList />
    </RequirePermission>
  );
}
