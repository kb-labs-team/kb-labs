/**
 * @module @kb-labs/studio-app/pages/project-access-page
 *
 * Project Access & Membership Policy UI (`/projects/:projectId/access` & `/settings/access`,
 * ADR-0063 §4.2, `S-401.2`, `S-401.3`, `S-401.5`, `S-401.7`).
 *
 * Controls:
 *   - Project visibility (`organization` vs `private`)
 *   - Additive multi-role project assignments (`mode: 'explicit', roleIds: [...]`)
 *   - Explicit `Exclude from project` (`mode: 'explicit', roleIds: [], blockIdpSync: true`)
 *     overriding both organization defaults and IdP group synchronization
 *   - `Restore inheritance` (`mode: 'inherit', roleIds: [], blockIdpSync: false`)
 */

import * as React from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import {
  UIAlert,
  UIBox,
  UIButton,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UISpace,
  UITable,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '../auth/auth-provider.js';
import { ForbiddenPage, RequireAuth } from '../auth/guards.js';
import { authClient } from '../auth/shared-client.js';
import { DataSourcesContext } from '../providers/data-sources-provider.js';
import { useProjectContext } from '../providers/project-context-provider.js';
import type { RoleRecord } from './admin-roles-page.js';
import { ProjectQuotasTab } from './project-quotas-tab.js';
import styles from './project-access-page.module.css';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ProjectVisibility = 'organization' | 'private';

export interface ProjectAccessMember {
  userId: string;
  email?: string;
  username?: string;
  displayName?: string;
  isOwner?: boolean;
  mode: 'inherit' | 'explicit';
  blockIdpSync?: boolean;
  roleIds: string[];
  idpRoleIds?: string[];
}

export interface ProjectAccessData {
  projectId: string;
  visibility: ProjectVisibility;
  defaultProjectRoleId?: string;
  policyRevision?: number;
  roles?: RoleRecord[];
  members: ProjectAccessMember[];
}

const DEFAULT_PROJECT_ROLE_OPTIONS = [
  { value: 'project-admin', label: 'Project Admin' },
  { value: 'developer', label: 'Developer' },
  { value: 'viewer', label: 'Viewer' },
];

function extractErrorMessage(err: unknown, fallback: string): string {
  const body = (err as { body?: unknown } | null)?.body;
  if (body && typeof body === 'object') {
    const failure = normalizeStudioFailure(body);
    if (failure.message && failure.code !== 'KB_RUNTIME_UNEXPECTED') {
      return failure.message;
    }
    const raw = body as { error?: unknown; message?: unknown };
    if (typeof raw.message === 'string' && raw.message) {
      return raw.message;
    }
    if (typeof raw.error === 'string' && raw.error) {
      return raw.error;
    }
  }
  return fallback;
}

function getMemberDisplayLabel(member: ProjectAccessMember): string {
  return member.email ?? member.username ?? member.displayName ?? member.userId;
}

function isExcludedMember(member: ProjectAccessMember): boolean {
  return member.mode === 'explicit' && member.roleIds.length === 0;
}

// ── Inner Component ───────────────────────────────────────────────────────────

function ProjectAccessContent() {
  const params = useParams<{ projectId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const projectCtx = useProjectContext();
  const auth = useAuth();
  const { t } = useLocale();
  const activeTab = searchParams.get('tab') === 'quotas' ? 'quotas' : 'access';

  const targetProjectId = params.projectId ?? projectCtx.projectId;
  const sources = React.useContext(DataSourcesContext);
  const [allProjects, setAllProjects] = React.useState<Array<{ id: string; name?: string }>>([]);
  React.useEffect(() => {
    const projectsSource = sources?.projects;
    if (!projectsSource) {
      return;
    }
    let active = true;
    void projectsSource
      .listProjects()
      .then((list) => {
        if (active && Array.isArray(list)) {
          setAllProjects(list);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [sources?.projects]);
  const targetProjectName = React.useMemo(
    () => allProjects.find((p) => p.id === targetProjectId)?.name ?? targetProjectId ?? '',
    [allProjects, targetProjectId],
  );

  const canViewProjectAccess =
    auth.permissions.has(WILDCARD_PERMISSION) ||
    auth.permissions.has('project:members:manage') ||
    auth.permissions.has('users:read');
  const canManageMembers =
    auth.permissions.has(WILDCARD_PERMISSION) ||
    auth.permissions.has('project:members:manage');

  const [visibility, setVisibility] = React.useState<ProjectVisibility>('organization');
  const [defaultProjectRoleId, setDefaultProjectRoleId] = React.useState<string | undefined>(
    undefined,
  );
  const [members, setMembers] = React.useState<ProjectAccessMember[]>([]);
  const [projectRoles, setProjectRoles] = React.useState<RoleRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [savingKey, setSavingKey] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);

  // Add member controls
  const [newUserId, setNewUserId] = React.useState('');
  const [newRoleIds, setNewRoleIds] = React.useState<string[]>(['developer']);

  const loadAccess = React.useCallback(async () => {
    if (!targetProjectId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const encodedId = encodeURIComponent(targetProjectId);
      const [accessRes, rolesRes] = await Promise.all([
        authClient.fetch<ProjectAccessData>(`/v1/projects/${encodedId}/access`),
        authClient
          .fetch<{ roles?: RoleRecord[] } | RoleRecord[]>('/auth/roles')
          .catch(() => null),
      ]);

      setVisibility(accessRes.visibility ?? 'organization');
      setDefaultProjectRoleId(accessRes.defaultProjectRoleId);
      setMembers(Array.isArray(accessRes.members) ? accessRes.members : []);

      const externalRoles = Array.isArray(rolesRes)
        ? rolesRes
        : Array.isArray(rolesRes?.roles)
          ? rolesRes.roles
          : [];
      const combinedRoles =
        accessRes.roles && accessRes.roles.length > 0 ? accessRes.roles : externalRoles;
      setProjectRoles(combinedRoles.filter((r) => r.scope === 'project'));
    } catch (err) {
      setError(extractErrorMessage(err, t('projects.access.loadError', undefined, 'Failed to load project access policy')));
    } finally {
      setLoading(false);
    }
  }, [targetProjectId, t]);

  React.useEffect(() => {
    if (canViewProjectAccess) {
      void loadAccess();
    }
  }, [canViewProjectAccess, loadAccess]);

  if (!canViewProjectAccess) {
    return <ForbiddenPage />;
  }

  if (!targetProjectId) {
    return (
      <UIPage>
        <UIPageHeader title={t('projects.access.title', undefined, 'Project access')} />
        <UIEmptyState
          title={t('projects.access.noProjectTitle', undefined, 'No active project selected')}
          description={t(
            'projects.access.noProjectDescription',
            undefined,
            'Select a project from the project switcher to configure its access policy.',
          )}
        />
      </UIPage>
    );
  }

  const roleOptions =
    projectRoles.length > 0
      ? projectRoles.map((r) => ({ value: r.slug || r.roleId, label: r.title }))
      : DEFAULT_PROJECT_ROLE_OPTIONS;

  const syncCallerProjectPermissions = async () => {
    if (targetProjectId === projectCtx.projectId && auth.refreshPermissions) {
      await auth.refreshPermissions(targetProjectId);
    }
  };

  const handleVisibilityChange = async (nextVisibility: ProjectVisibility) => {
    if (!canManageMembers || nextVisibility === visibility) {
      return;
    }
    setSavingKey('visibility');
    setError(null);
    setStatusMessage(null);
    try {
      const encodedId = encodeURIComponent(targetProjectId);
      await authClient.fetch<unknown>(`/v1/projects/${encodedId}/access`, {
        method: 'PUT',
        body: JSON.stringify({ visibility: nextVisibility }),
      });
      setVisibility(nextVisibility);
      await loadAccess();
      await syncCallerProjectPermissions();
      const visLabel =
        nextVisibility === 'private'
          ? t('projects.access.visibilityPrivate', undefined, 'Private')
          : t('projects.access.visibilityOrganization', undefined, 'Organization');
      setStatusMessage(
        t('projects.access.visibilityUpdated', { visibility: visLabel }, 'Project visibility updated to {visibility}.'),
      );
    } catch (err) {
      setError(extractErrorMessage(err, t('projects.access.visibilityError', undefined, 'Failed to update project visibility')));
    } finally {
      setSavingKey(null);
    }
  };

  const submitMemberMutation = async (
    mutationKey: string,
    memberPatch: {
      userId: string;
      mode: 'inherit' | 'explicit';
      roleIds: string[];
      blockIdpSync: boolean;
    },
    successText: string,
  ) => {
    if (!canManageMembers) {
      return;
    }
    setSavingKey(mutationKey);
    setError(null);
    setStatusMessage(null);

    const nextMembers: ProjectAccessMember[] = (() => {
      const exists = members.some((m) => m.userId === memberPatch.userId);
      if (exists) {
        return members.map((m) =>
          m.userId === memberPatch.userId
            ? {
                ...m,
                mode: memberPatch.mode,
                roleIds: memberPatch.roleIds,
                blockIdpSync: memberPatch.blockIdpSync,
              }
            : m,
        );
      }
      return [
        ...members,
        {
          userId: memberPatch.userId,
          mode: memberPatch.mode,
          roleIds: memberPatch.roleIds,
          blockIdpSync: memberPatch.blockIdpSync,
        },
      ];
    })();

    const encodedId = encodeURIComponent(targetProjectId);
    const bodyPayload = JSON.stringify({
      visibility,
      ...memberPatch,
      members: nextMembers.map((m) => ({
        userId: m.userId,
        mode: m.mode,
        roleIds: m.roleIds,
        blockIdpSync: Boolean(m.blockIdpSync),
      })),
    });

    try {
      try {
        await authClient.fetch<unknown>(`/v1/projects/${encodedId}/access`, {
          method: 'PUT',
          body: bodyPayload,
        });
      } catch (primaryErr) {
        if ((primaryErr as { status?: number } | null)?.status === 404) {
          await authClient.fetch<unknown>(`/v1/projects/${encodedId}/access/members`, {
            method: 'PUT',
            body: bodyPayload,
          });
        } else {
          throw primaryErr;
        }
      }
      await loadAccess();
      await syncCallerProjectPermissions();
      setStatusMessage(successText);
    } catch (err) {
      setError(extractErrorMessage(err, t('projects.access.memberUpdateError', undefined, 'Failed to update project member access')));
    } finally {
      setSavingKey(null);
    }
  };

  const handleAddMember = async (event: React.FormEvent) => {
    event.preventDefault();
    const userId = newUserId.trim();
    if (!userId || newRoleIds.length === 0) {
      setError(t('projects.access.userAndRoleRequired', undefined, 'Specify a user and at least one project role'));
      return;
    }
    await submitMemberMutation(
      `add:${userId}`,
      {
        userId,
        mode: 'explicit',
        roleIds: newRoleIds,
        blockIdpSync: false,
      },
      t('projects.access.grantedNotice', { userId }, 'Granted project access to {userId}.'),
    );
    setNewUserId('');
  };

  const policyLabel = (member: ProjectAccessMember) => {
    if (isExcludedMember(member)) {
      return t('projects.access.policyExcluded', undefined, 'Excluded');
    }
    return member.mode === 'explicit'
      ? t('projects.access.policyExplicit', undefined, 'Explicit')
      : t('projects.access.policyInherited', undefined, 'Inherited');
  };

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('projects.access.title', undefined, 'Project access')}
        description={t(
          'projects.access.description',
          { projectId: targetProjectName },
          'Visibility, explicit role overrides, and membership exclusions for {projectId}.',
        )}
        tabs={
          <UITabs
            activeKey={activeTab}
            onChange={(key) => {
              if (key === 'quotas') {
                setSearchParams({ tab: 'quotas' });
              } else {
                setSearchParams({});
              }
            }}
            items={[
              { key: 'access', label: t('projects.access.tabAccess', undefined, 'Access'), children: null },
              { key: 'quotas', label: t('projects.access.tabQuotas', undefined, 'Quotas'), children: null },
            ]}
          />
        }
      />

      <UIBox mt={4}>
      {activeTab === 'quotas' ? (
        <ProjectQuotasTab projectId={targetProjectId} />
      ) : (
        <>

      {error && (
        <UIBox mb={4}>
          <UIAlert variant="error" message={error} showIcon />
        </UIBox>
      )}
      {statusMessage && (
        <UIBox mb={4}>
          <div role="status">
            <UIAlert variant="success" message={statusMessage} showIcon />
          </div>
        </UIBox>
      )}

      {loading ? (
        <UISkeletonTable columns={['2fr', '140px', '120px', '100px']} rows={5} />
      ) : (
        <>
          {/* Visibility section (S-401.2, S-401.5) */}
          <section className={styles.sectionPanel} aria-label={t('projects.access.visibilityTitle', undefined, 'Project visibility')}>
            <div className={styles.visibilityRow}>
              <div>
                <h2 className={styles.sectionTitle}>{t('projects.access.visibilityTitle', undefined, 'Project visibility')}</h2>
                <p className={styles.sectionDesc}>
                  {visibility === 'organization'
                    ? t(
                        'projects.access.visibilityOrgDesc',
                        {
                          role: defaultProjectRoleId ?? t('projects.access.defaultProjectRole', undefined, 'the default project role'),
                        },
                        'Organization members automatically inherit {role} unless explicitly overridden or excluded.',
                      )
                    : t(
                        'projects.access.visibilityPrivateDesc',
                        undefined,
                        'Private project — only explicit project members and global administrators can discover or access this project.',
                      )}
                </p>
              </div>
              <UISegmented
                aria-label={t('projects.access.visibilityTitle', undefined, 'Project visibility')}
                value={visibility}
                disabled={!canManageMembers || savingKey === 'visibility'}
                options={[
                  { label: t('projects.access.visibilityOrganization', undefined, 'Organization'), value: 'organization' },
                  { label: t('projects.access.visibilityPrivate', undefined, 'Private'), value: 'private' },
                ]}
                onChange={(val) => {
                  if (val === 'organization' || val === 'private') {
                    void handleVisibilityChange(val);
                  }
                }}
              />
            </div>
          </section>

          {/* Grant explicit member access (S-401.5) */}
          {canManageMembers && (
            <section className={styles.sectionPanel} aria-label={t('projects.access.addMemberAria', undefined, 'Add project member')}>
              <h2 className={styles.sectionTitle}>{t('projects.access.grantSectionTitle', undefined, 'Grant explicit member access')}</h2>
              <form
                aria-label={t('projects.access.addMemberFormAria', undefined, 'add project member form')}
                className={styles.addMemberForm}
                onSubmit={(e) => {
                  void handleAddMember(e);
                }}
              >
                <UIField label={t('projects.access.userIdOrEmailLabel', undefined, 'User ID or email')} htmlFor="project-member-user">
                  <UIInput
                    id="project-member-user"
                    aria-label={t('projects.access.memberUserAria', undefined, 'Member user ID or email')}
                    placeholder={t('projects.access.memberUserPlaceholder', undefined, 'teammate@company.com')}
                    value={newUserId}
                    disabled={savingKey !== null}
                    onChange={setNewUserId}
                  />
                </UIField>

                <UIField label={t('projects.access.projectRolesLabel', undefined, 'Project roles')} htmlFor="project-member-roles">
                  <UISelect
                    id="project-member-roles"
                    mode="multiple"
                    fullWidth
                    aria-label={t('projects.access.grantRolesAria', undefined, 'Grant project roles')}
                    placeholder={t('projects.access.selectRolesPlaceholder', undefined, 'Select one or more roles')}
                    value={newRoleIds}
                    disabled={savingKey !== null}
                    options={roleOptions}
                    onChange={(vals) => {
                      if (Array.isArray(vals)) {
                        setNewRoleIds(vals.map((v) => String(v)));
                      }
                    }}
                  />
                </UIField>

                <UIButton
                  htmlType="submit"
                  variant="primary"
                  loading={savingKey?.startsWith('add:')}
                  disabled={savingKey !== null}
                >
                  {t('projects.access.grantAccess', undefined, 'Grant access')}
                </UIButton>
              </form>
            </section>
          )}

          {/* Members policy table (S-401.3, S-401.7) */}
          {members.length === 0 ? (
            <UIEmptyState
              title={t('projects.access.emptyMembersTitle', undefined, 'No explicit project member policies')}
              description={
                visibility === 'private'
                  ? t(
                      'projects.access.emptyPrivateDesc',
                      undefined,
                      'Grant explicit access above so team members can access this private project.',
                    )
                  : t(
                      'projects.access.emptyOrgDesc',
                      undefined,
                      'All organization members currently inherit default organization access.',
                    )
              }
            />
          ) : (
            <UITable<ProjectAccessMember>
              ariaLabel={t('projects.access.membersTableAria', undefined, 'Project members')}
              dataSource={members}
              rowKey="userId"
              pagination={false}
              scroll={{ x: 'max-content' }}
              mobileCardRender={(member) => {
                const label = getMemberDisplayLabel(member);
                const excluded = isExcludedMember(member);
                const busy = savingKey === `member:${member.userId}`;
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span className={styles.memberPrimary}>{label}</span>
                      <UITag variant={excluded ? 'error' : member.mode === 'explicit' ? 'info' : 'neutral'}>
                        {policyLabel(member)}
                      </UITag>
                    </div>
                    <UISelect
                      mode="multiple"
                      fullWidth
                      aria-label={t('projects.access.rolesForMemberAria', { member: label }, 'Project roles for {member}')}
                      placeholder={
                        excluded
                          ? t('projects.access.excludedZeroRoles', undefined, 'Excluded (zero roles)')
                          : t('projects.access.inheritedRolesPlaceholder', undefined, 'Inherited roles')
                      }
                      value={member.roleIds}
                      disabled={!canManageMembers || Boolean(member.isOwner) || busy}
                      options={roleOptions}
                      onChange={(vals) => {
                        if (Array.isArray(vals)) {
                          const nextRoleIds = vals.map((v) => String(v));
                          void submitMemberMutation(
                            `member:${member.userId}`,
                            {
                              userId: member.userId,
                              mode: 'explicit',
                              roleIds: nextRoleIds,
                              blockIdpSync: nextRoleIds.length === 0,
                            },
                            t('projects.access.updatedRolesNotice', { member: label }, 'Updated project roles for {member}.'),
                          );
                        }
                      }}
                    />
                    <UISpace size="small" wrap>
                      <UIButton
                        size="small"
                        danger
                        disabled={!canManageMembers || Boolean(member.isOwner) || excluded || busy}
                        onClick={() => {
                          void submitMemberMutation(
                            `member:${member.userId}`,
                            {
                              userId: member.userId,
                              mode: 'explicit',
                              roleIds: [],
                              blockIdpSync: true,
                            },
                            t(
                              'projects.access.excludedNotice',
                              { member: label, projectId: targetProjectId },
                              'Excluded {member} from {projectId}.',
                            ),
                          );
                        }}
                      >
                        {t('projects.access.excludeFromProject', undefined, 'Exclude from project')}
                      </UIButton>
                      <UIButton
                        size="small"
                        disabled={!canManageMembers || Boolean(member.isOwner) || member.mode === 'inherit' || busy}
                        onClick={() => {
                          void submitMemberMutation(
                            `member:${member.userId}`,
                            {
                              userId: member.userId,
                              mode: 'inherit',
                              roleIds: [],
                              blockIdpSync: false,
                            },
                            t('projects.access.restoredNotice', { member: label }, 'Restored inherited access for {member}.'),
                          );
                        }}
                      >
                        {t('projects.access.restoreInheritance', undefined, 'Restore inheritance')}
                      </UIButton>
                    </UISpace>
                  </div>
                );
              }}
              columns={[
                {
                  key: 'member',
                  title: t('projects.access.colMember', undefined, 'Member'),
                  render: (_value, member) => {
                    const label = getMemberDisplayLabel(member);
                    return (
                      <div className={styles.memberIdentity}>
                        <span className={styles.memberPrimary}>{label}</span>
                      </div>
                    );
                  },
                },
                {
                  key: 'policy',
                  title: t('projects.access.colPolicy', undefined, 'Policy'),
                  render: (_value, member) => {
                    const excluded = isExcludedMember(member);
                    return (
                      <UISpace size="small" wrap>
                        {member.isOwner && (
                          <UITag variant="info">
                            <UIIcon name="lock" /> {t('projects.access.ownerBadge', undefined, 'Owner')}
                          </UITag>
                        )}
                        <UITag
                          variant={
                            excluded ? 'error' : member.mode === 'explicit' ? 'info' : 'neutral'
                          }
                        >
                          {policyLabel(member)}
                        </UITag>
                        {member.idpRoleIds && member.idpRoleIds.length > 0 && (
                          <UITag variant="default">
                            {t(
                              'projects.access.idpRolesTag',
                              { roles: member.idpRoleIds.join(', ') },
                              'IdP: {roles}',
                            )}
                            {excluded || member.blockIdpSync
                              ? ` ${t('projects.access.blockedSuffix', undefined, '(blocked)')}`
                              : ''}
                          </UITag>
                        )}
                      </UISpace>
                    );
                  },
                },
                {
                  key: 'roles',
                  title: t('projects.access.colRoles', undefined, 'Project roles'),
                  render: (_value, member) => {
                    const label = getMemberDisplayLabel(member);
                    const excluded = isExcludedMember(member);
                    const busy = savingKey === `member:${member.userId}`;
                    return (
                      <UISelect
                        mode="multiple"
                        aria-label={t('projects.access.rolesForMemberAria', { member: label }, 'Project roles for {member}')}
                        placeholder={
                          excluded
                            ? t('projects.access.excludedZeroRoles', undefined, 'Excluded (zero roles)')
                            : t('projects.access.inheritedDefaultPlaceholder', undefined, 'Inherited default')
                        }
                        value={member.roleIds}
                        disabled={!canManageMembers || Boolean(member.isOwner) || busy}
                        className={styles.memberRolesSelect}
                        options={roleOptions}
                        onChange={(vals) => {
                          if (Array.isArray(vals)) {
                            const nextRoleIds = vals.map((v) => String(v));
                            void submitMemberMutation(
                              `member:${member.userId}`,
                              {
                                userId: member.userId,
                                mode: 'explicit',
                                roleIds: nextRoleIds,
                                blockIdpSync: nextRoleIds.length === 0,
                              },
                              t('projects.access.updatedRolesNotice', { member: label }, 'Updated project roles for {member}.'),
                            );
                          }
                        }}
                      />
                    );
                  },
                },
                {
                  key: 'actions',
                  title: t('projects.access.colActions', undefined, 'Actions'),
                  align: 'right',
                  render: (_value, member) => {
                    const label = getMemberDisplayLabel(member);
                    const excluded = isExcludedMember(member);
                    const busy = savingKey === `member:${member.userId}`;
                    return (
                      <div className={styles.memberActionsStack}>
                        <UIButton
                          size="small"
                          danger
                          disabled={
                            !canManageMembers || Boolean(member.isOwner) || excluded || busy
                          }
                          onClick={() => {
                            void submitMemberMutation(
                              `member:${member.userId}`,
                              {
                                userId: member.userId,
                                mode: 'explicit',
                                roleIds: [],
                                blockIdpSync: true,
                              },
                              t(
                                'projects.access.excludedNotice',
                                { member: label, projectId: targetProjectId },
                                'Excluded {member} from {projectId}.',
                              ),
                            );
                          }}
                        >
                          {t('projects.access.excludeFromProject', undefined, 'Exclude from project')}
                        </UIButton>
                        <UIButton
                          size="small"
                          disabled={
                            !canManageMembers ||
                            Boolean(member.isOwner) ||
                            member.mode === 'inherit' ||
                            busy
                          }
                          onClick={() => {
                            void submitMemberMutation(
                              `member:${member.userId}`,
                              {
                                userId: member.userId,
                                mode: 'inherit',
                                roleIds: [],
                                blockIdpSync: false,
                              },
                              t('projects.access.restoredNotice', { member: label }, 'Restored inherited access for {member}.'),
                            );
                          }}
                        >
                          {t('projects.access.restoreInheritance', undefined, 'Restore inheritance')}
                        </UIButton>
                      </div>
                    );
                  },
                },
              ]}
            />
          )}
        </>
      )}
        </>
      )}
      </UIBox>
    </UIPage>
  );
}

export function ProjectAccessPage() {
  return (
    <RequireAuth>
      <ProjectAccessContent />
    </RequireAuth>
  );
}
