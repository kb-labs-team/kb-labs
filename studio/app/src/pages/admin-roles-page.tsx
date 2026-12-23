/**
 * @module @kb-labs/studio-app/pages/admin-roles-page
 *
 * Studio Role Matrix & Plugin Capability Catalog (`/admin/roles`, ADR-0063 §3 & §5,
 * `S-401.1`, `S-402.1`, `S-403.1`, `S-400.1`, `S-400.10`).
 */

import * as React from 'react';
import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import { useLocale } from '@kb-labs/studio-hooks';
import { normalizeStudioFailure } from '@kb-labs/studio-federation';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UIConfirmModal,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISkeleton,
  UISpace,
  UISwitch,
  UITag,
} from '@kb-labs/studio-ui-kit';
import { useAuth } from '../auth/auth-provider.js';
import { ForbiddenPage, RequireAuth } from '../auth/guards.js';
import { authClient } from '../auth/shared-client.js';
import styles from './admin-roles-page.module.css';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RoleRecord {
  roleId: string;
  tenantId?: string;
  slug: string;
  title: string;
  description?: string;
  scope: 'organization' | 'project';
  permissions: string[];
  builtIn?: boolean;
  immutablePermissions?: boolean;
  revision?: number;
}

export interface CatalogPlatformPermission {
  id: string;
  title: string;
  description?: string;
}

export interface CatalogPluginCapability {
  id: string;
  permissionId: string;
  title: string;
  description?: string;
}

export interface CatalogPluginEntry {
  pluginId: string;
  title: string;
  accessPermissionId: string;
  capabilities: CatalogPluginCapability[];
}

interface RawCatalogPluginCapability {
  id: string;
  permissionId?: string;
  title?: string;
  description?: string;
}

interface RawCatalogResponse {
  platformPermissions?: ReadonlyArray<
    string | { id: string; title?: string; description?: string }
  >;
  plugins?: ReadonlyArray<{
    pluginId: string;
    title?: string;
    displayName?: string;
    accessPermissionId?: string;
    capabilities?: readonly RawCatalogPluginCapability[];
  }>;
}

function normalizePlatformPermissions(
  raw: RawCatalogResponse['platformPermissions'],
): CatalogPlatformPermission[] {
  const source = raw && raw.length > 0 ? raw : Object.values(PERMISSIONS);
  return source.map((entry) =>
    typeof entry === 'string'
      ? { id: entry, title: entry }
      : {
          id: entry.id,
          title: entry.title ?? entry.id,
          description: entry.description,
        },
  );
}

function normalizeCatalogPlugins(raw: RawCatalogResponse['plugins']): CatalogPluginEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((plugin) => {
    const accessPermissionId =
      plugin.accessPermissionId ?? `plugin:${plugin.pluginId}:access`;
    const rawCapabilities: readonly RawCatalogPluginCapability[] = plugin.capabilities ?? [];
    const capabilities: CatalogPluginCapability[] = rawCapabilities.map(
      (cap: RawCatalogPluginCapability) => {
      const permissionId =
        cap.permissionId ??
        (cap.id.startsWith('plugin:') ? cap.id : `plugin:${plugin.pluginId}:${cap.id}`);
      return {
        id: cap.id,
        permissionId,
        title: cap.title ?? cap.id,
        description: cap.description,
      };
    });
    return {
      pluginId: plugin.pluginId,
      title: plugin.title ?? plugin.displayName ?? plugin.pluginId,
      accessPermissionId,
      capabilities,
    };
  });
}

function extractErrorMessage(err: unknown, fallback: string): string {
  const body = (err as { body?: unknown } | null)?.body;
  if (body && typeof body === 'object') {
    const failure = normalizeStudioFailure(body);
    if (failure.message && failure.code !== 'KB_RUNTIME_UNEXPECTED') {
      return failure.message;
    }
    const directError = (body as { error?: unknown; message?: unknown });
    if (typeof directError.message === 'string' && directError.message) {
      return directError.message;
    }
    if (typeof directError.error === 'string' && directError.error) {
      return directError.error;
    }
  }
  return fallback;
}

function slugifyRoleTitle(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ── Inner Matrix Component ────────────────────────────────────────────────────

function RolesMatrix() {
  const auth = useAuth();
  const { t } = useLocale();

  const canViewRoles =
    auth.permissions.has(WILDCARD_PERMISSION) ||
    auth.permissions.has('iam:roles:manage') ||
    auth.permissions.has('users:read');
  const canManageRoles =
    auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has('iam:roles:manage');

  const callerCanGrant = React.useCallback(
    (permissionId: string): boolean =>
      auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has(permissionId),
    [auth.permissions],
  );

  const [roles, setRoles] = React.useState<RoleRecord[]>([]);
  const [platformPermissions, setPlatformPermissions] = React.useState<
    CatalogPlatformPermission[]
  >([]);
  const [plugins, setPlugins] = React.useState<CatalogPluginEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);

  const [creatingNew, setCreatingNew] = React.useState(false);
  const [selectedRoleId, setSelectedRoleId] = React.useState<string | null>(null);

  // Draft fields for either editing `selectedRole` or creating a new custom role
  const [draftTitle, setDraftTitle] = React.useState('');
  const [draftSlug, setDraftSlug] = React.useState('');
  const [slugTouched, setSlugTouched] = React.useState(false);
  const [draftDescription, setDraftDescription] = React.useState('');
  const [draftScope, setDraftScope] = React.useState<'organization' | 'project'>('project');
  const [draftPermissions, setDraftPermissions] = React.useState<Set<string>>(new Set());

  const applyRoleToDraft = React.useCallback((role: RoleRecord) => {
    setDraftTitle(role.title);
    setDraftSlug(role.slug);
    setSlugTouched(true);
    setDraftDescription(role.description ?? '');
    setDraftScope(role.scope);
    setDraftPermissions(new Set(role.permissions));
  }, []);

  const loadRolesAndCatalog = React.useCallback(
    async (preferredRoleId?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const [rolesRes, catalogRes] = await Promise.all([
          authClient.fetch<{ roles?: RoleRecord[] } | RoleRecord[]>('/auth/roles'),
          authClient.fetch<RawCatalogResponse>('/v1/admin/rbac/catalog'),
        ]);
        const loadedRoles = Array.isArray(rolesRes)
          ? rolesRes
          : Array.isArray(rolesRes?.roles)
            ? rolesRes.roles
            : [];
        setRoles(loadedRoles);
        setPlatformPermissions(normalizePlatformPermissions(catalogRes?.platformPermissions));
        setPlugins(normalizeCatalogPlugins(catalogRes?.plugins));

        const targetRole =
          (preferredRoleId
            ? loadedRoles.find((r) => r.roleId === preferredRoleId || r.slug === preferredRoleId)
            : undefined) ?? loadedRoles[0];
        if (targetRole) {
          setCreatingNew(false);
          setSelectedRoleId(targetRole.roleId);
          applyRoleToDraft(targetRole);
        }
      } catch (err) {
        setError(extractErrorMessage(err, t('admin.roles.loadError', undefined, 'Failed to load roles and RBAC catalog')));
      } finally {
        setLoading(false);
      }
    },
    [applyRoleToDraft, t],
  );

  React.useEffect(() => {
    if (canViewRoles) {
      void loadRolesAndCatalog();
    }
  }, [canViewRoles, loadRolesAndCatalog]);

  if (!canViewRoles) {
    return <ForbiddenPage />;
  }

  const selectedRole = creatingNew
    ? undefined
    : roles.find((r) => r.roleId === selectedRoleId);

  const isImmutable = Boolean(
    !creatingNew &&
      selectedRole &&
      (selectedRole.immutablePermissions ||
        selectedRole.slug === 'system:owner' ||
        selectedRole.roleId === 'system:owner' ||
        selectedRole.permissions.includes(WILDCARD_PERMISSION)),
  );
  const hasWildcard = Boolean(
    !creatingNew && selectedRole?.permissions.includes(WILDCARD_PERMISSION),
  );

  const startCreateRole = () => {
    setError(null);
    setStatusMessage(null);
    setCreatingNew(true);
    setSelectedRoleId(null);
    setDraftTitle('');
    setDraftSlug('');
    setSlugTouched(false);
    setDraftDescription('');
    setDraftScope('project');
    setDraftPermissions(new Set());
  };

  const selectExistingRole = (role: RoleRecord) => {
    setError(null);
    setStatusMessage(null);
    setCreatingNew(false);
    setSelectedRoleId(role.roleId);
    applyRoleToDraft(role);
  };

  const togglePermission = (permissionId: string, nextChecked: boolean) => {
    if (!canManageRoles || isImmutable || !callerCanGrant(permissionId)) {
      return;
    }
    setDraftPermissions((previous) => {
      const next = new Set(previous);
      if (nextChecked) {
        next.add(permissionId);
      } else {
        next.delete(permissionId);
      }
      return next;
    });
  };

  const togglePluginMasterAccess = (plugin: CatalogPluginEntry, nextEnabled: boolean) => {
    if (!canManageRoles || isImmutable || !callerCanGrant(plugin.accessPermissionId)) {
      return;
    }
    setDraftPermissions((previous) => {
      const next = new Set(previous);
      if (nextEnabled) {
        next.add(plugin.accessPermissionId);
      } else {
        next.delete(plugin.accessPermissionId);
        // Hiding a plugin clears its nested capabilities that are within caller's ceiling
        for (const cap of plugin.capabilities) {
          if (callerCanGrant(cap.permissionId)) {
            next.delete(cap.permissionId);
          }
        }
      }
      return next;
    });
  };

  const togglePluginCapability = (
    plugin: CatalogPluginEntry,
    capability: CatalogPluginCapability,
    nextChecked: boolean,
  ) => {
    if (!canManageRoles || isImmutable || !callerCanGrant(capability.permissionId)) {
      return;
    }
    setDraftPermissions((previous) => {
      const next = new Set(previous);
      if (nextChecked) {
        next.add(capability.permissionId);
        // Tier-2 capabilities require Tier-1 `plugin:<id>:access` (ADR-0063 §5.2)
        if (callerCanGrant(plugin.accessPermissionId)) {
          next.add(plugin.accessPermissionId);
        }
      } else {
        next.delete(capability.permissionId);
      }
      return next;
    });
  };

  const handleSave = async () => {
    setError(null);
    setStatusMessage(null);

    const title = draftTitle.trim();
    const slug = (slugTouched ? draftSlug : slugifyRoleTitle(title)).trim();
    if (!title || (creatingNew && !slug)) {
      setError(t('admin.roles.titleSlugRequired', undefined, 'Role title and slug are required'));
      return;
    }

    setSaving(true);
    try {
      const permissionsPayload = Array.from(draftPermissions).sort();
      if (creatingNew) {
        const created = await authClient.fetch<{ role?: RoleRecord; roleId?: string }>(
          '/auth/roles',
          {
            method: 'POST',
            body: JSON.stringify({
              slug,
              title,
              ...(draftDescription.trim() ? { description: draftDescription.trim() } : {}),
              scope: draftScope,
              permissions: permissionsPayload,
            }),
          },
        );
        const createdId = created?.role?.roleId ?? created?.roleId ?? slug;
        await loadRolesAndCatalog(createdId);
        const scopeLabel = draftScope === 'organization'
          ? t('admin.roles.scopeOrganizationLower', undefined, 'organization')
          : t('admin.roles.scopeProjectLower', undefined, 'project');
        setStatusMessage(
          t(
            'admin.roles.createdNotice',
            { scope: scopeLabel, title },
            'Created {scope} role "{title}".',
          ),
        );
      } else if (selectedRole) {
        await authClient.fetch<unknown>(
          `/auth/roles/${encodeURIComponent(selectedRole.roleId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              title,
              description: draftDescription.trim(),
              permissions: permissionsPayload,
              ...(selectedRole.revision !== undefined ? { revision: selectedRole.revision } : {}),
            }),
          },
        );
        await loadRolesAndCatalog(selectedRole.roleId);
        setStatusMessage(t('admin.roles.savedNotice', { title }, 'Saved changes to "{title}".'));
      }
    } catch (err) {
      setError(extractErrorMessage(err, t('admin.roles.saveError', undefined, 'Failed to save role')));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedRole || selectedRole.builtIn || isImmutable) {
      return;
    }
    setDeleting(true);
    setError(null);
    setStatusMessage(null);
    try {
      await authClient.fetch<unknown>(
        `/auth/roles/${encodeURIComponent(selectedRole.roleId)}`,
        { method: 'DELETE' },
      );
      setDeleteConfirmOpen(false);
      await loadRolesAndCatalog();
      setStatusMessage(
        t('admin.roles.deletedNotice', { title: selectedRole.title }, 'Deleted role "{title}".'),
      );
    } catch (err) {
      setDeleteConfirmOpen(false);
      setError(extractErrorMessage(err, t('admin.roles.deleteError', undefined, 'Failed to delete role')));
    } finally {
      setDeleting(false);
    }
  };

  const roleScopeLabel = (scope: RoleRecord['scope']) =>
    scope === 'organization'
      ? t('admin.roles.scopeOrganization', undefined, 'Organization')
      : t('admin.roles.scopeProject', undefined, 'Project');

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('admin.roles.title', undefined, 'Roles & permissions')}
        description={t(
          'admin.roles.description',
          undefined,
          'Configure organization and project roles, platform capabilities, and per-plugin visibility.',
        )}
        actions={
          canManageRoles && !creatingNew ? (
            <UIButton
              variant="primary"
              icon={<UIIcon name="plus" />}
              onClick={startCreateRole}
            >
              {t('admin.roles.newRole', undefined, 'New role')}
            </UIButton>
          ) : undefined
        }
      />

      {error && (
        <div style={{ marginBottom: 16 }}>
          <UIAlert variant="error" message={error} showIcon />
        </div>
      )}
      {statusMessage && (
        <div style={{ marginBottom: 16 }} role="status">
          <UIAlert variant="success" message={statusMessage} showIcon />
        </div>
      )}

      {loading ? (
        <UISkeleton active lines={8} />
      ) : (
        <div className={styles.layout}>
          {/* Left role directory */}
          <aside className={styles.roleListPanel} aria-label={t('admin.roles.directoryAria', undefined, 'Roles directory')}>
            <div className={styles.roleListHeader}>
              <span>{t('admin.roles.listHeader', { count: roles.length }, 'Roles ({count})')}</span>
            </div>
            {roles.length === 0 && !creatingNew ? (
              <div style={{ padding: 16 }}>
                <UIEmptyState
                  title={t('admin.roles.emptyTitle', undefined, 'No roles found')}
                  description={t(
                    'admin.roles.emptyDescription',
                    undefined,
                    'Create a custom organization or project role to begin.',
                  )}
                />
              </div>
            ) : (
              <ul className={styles.roleList}>
                {roles.map((role) => {
                  const active = !creatingNew && role.roleId === selectedRole?.roleId;
                  const roleLocked =
                    role.immutablePermissions ||
                    role.slug === 'system:owner' ||
                    role.permissions.includes(WILDCARD_PERMISSION);
                  return (
                    <li key={role.roleId} className={styles.roleItem}>
                      <button
                        type="button"
                        className={[
                          styles.roleButton,
                          active && styles.roleButtonActive,
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => selectExistingRole(role)}
                      >
                        <span className={styles.roleButtonTop}>
                          <span className={styles.roleTitle}>{role.title}</span>
                          <UISpace size="small">
                            {roleLocked && (
                              <UITag variant="info">
                                <UIIcon name="lock" /> {t('admin.roles.immutable', undefined, 'Immutable')}
                              </UITag>
                            )}
                            <UITag variant="neutral">{role.scope}</UITag>
                          </UISpace>
                        </span>
                        <span className={styles.roleSlug}>{role.slug}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>

          {/* Right permission matrix */}
          {(creatingNew || selectedRole) && (
            <section
              className={styles.matrixPanel}
              aria-label={
                creatingNew
                  ? t('admin.roles.createAria', undefined, 'Create custom role')
                  : t('admin.roles.editAria', { title: selectedRole?.title ?? '' }, 'Edit role {title}')
              }
            >
              <div className={styles.matrixHeader}>
                <div>
                  <h2 className={styles.sectionTitle}>
                    {creatingNew ? t('admin.roles.newCustomRole', undefined, 'New custom role') : selectedRole?.title}
                  </h2>
                  <p className={styles.sectionSubtitle}>
                    {isImmutable
                      ? t(
                          'admin.roles.ownerImmutableHint',
                          undefined,
                          'Root Owner permissions are immutable and protected by platform invariant.',
                        )
                      : creatingNew
                        ? t(
                            'admin.roles.createHint',
                            undefined,
                            'Define scope and select permissions within your privilege ceiling.',
                          )
                        : t(
                            'admin.roles.scopeMeta',
                            {
                              scope: roleScopeLabel(selectedRole?.scope ?? 'project'),
                              slug: selectedRole?.slug ?? '',
                            },
                            '{scope} scope · {slug}',
                          )}
                  </p>
                </div>

                <UISpace size="small" wrap>
                  {creatingNew && roles.length > 0 && (
                    <UIButton
                      disabled={saving}
                      onClick={() => {
                        if (roles[0]) selectExistingRole(roles[0]);
                      }}
                    >
                      {t('common.cancel', undefined, 'Cancel')}
                    </UIButton>
                  )}
                  {!creatingNew && selectedRole && !selectedRole.builtIn && !isImmutable && canManageRoles && (
                    <UIButton
                      danger
                      disabled={saving || deleting}
                      onClick={() => setDeleteConfirmOpen(true)}
                    >
                      {t('admin.roles.deleteRole', undefined, 'Delete role')}
                    </UIButton>
                  )}
                  {canManageRoles && (
                    <UIButton
                      variant="primary"
                      loading={saving}
                      disabled={saving || isImmutable}
                      onClick={() => {
                        void handleSave();
                      }}
                    >
                      {creatingNew
                        ? t('admin.roles.createRole', undefined, 'Create role')
                        : t('admin.roles.saveChanges', undefined, 'Save changes')}
                    </UIButton>
                  )}
                </UISpace>
              </div>

              {/* Role metadata inputs */}
              <div className={styles.metaGrid}>
                <UIField label={t('admin.roles.roleTitleLabel', undefined, 'Role title')} htmlFor="role-title">
                  <UIInput
                    id="role-title"
                    aria-label={t('admin.roles.roleTitleLabel', undefined, 'Role title')}
                    value={draftTitle}
                    disabled={!canManageRoles || isImmutable || saving}
                    placeholder={t('admin.roles.roleTitlePlaceholder', undefined, 'e.g. QA Observer')}
                    onChange={(val) => {
                      setDraftTitle(val);
                      if (creatingNew && !slugTouched) {
                        setDraftSlug(slugifyRoleTitle(val));
                      }
                    }}
                  />
                </UIField>

                {creatingNew && (
                  <>
                    <UIField label={t('admin.roles.roleSlugLabel', undefined, 'Role slug')} htmlFor="role-slug">
                      <UIInput
                        id="role-slug"
                        aria-label={t('admin.roles.roleSlugLabel', undefined, 'Role slug')}
                        value={draftSlug}
                        disabled={!canManageRoles || saving}
                        placeholder={t('admin.roles.roleSlugPlaceholder', undefined, 'e.g. qa-observer')}
                        onChange={(val) => {
                          setSlugTouched(true);
                          setDraftSlug(val);
                        }}
                      />
                    </UIField>

                    <UIField label={t('admin.roles.roleScopeLabel', undefined, 'Role scope')} htmlFor="role-scope">
                      <UISegmented
                        id="role-scope"
                        aria-label={t('admin.roles.roleScopeLabel', undefined, 'Role scope')}
                        value={draftScope}
                        disabled={!canManageRoles || saving}
                        options={[
                          { label: t('admin.roles.scopeProject', undefined, 'Project'), value: 'project' },
                          { label: t('admin.roles.scopeOrganization', undefined, 'Organization'), value: 'organization' },
                        ]}
                        onChange={(val) => {
                          if (val === 'organization' || val === 'project') {
                            setDraftScope(val);
                          }
                        }}
                      />
                    </UIField>
                  </>
                )}

                <UIField label={t('admin.roles.roleDescriptionLabel', undefined, 'Description')} htmlFor="role-description">
                  <UIInput
                    id="role-description"
                    aria-label={t('admin.roles.roleDescriptionLabel', undefined, 'Role description')}
                    value={draftDescription}
                    disabled={!canManageRoles || isImmutable || saving}
                    placeholder={t('admin.roles.roleDescriptionPlaceholder', undefined, 'Optional summary of responsibilities')}
                    onChange={setDraftDescription}
                  />
                </UIField>
              </div>

              {/* Platform permissions */}
              <div className={styles.section}>
                <div>
                  <h3 className={styles.sectionTitle}>{t('admin.roles.platformPermissionsTitle', undefined, 'Platform permissions')}</h3>
                  <p className={styles.sectionSubtitle}>
                    {t(
                      'admin.roles.platformPermissionsHint',
                      undefined,
                      'Core platform capabilities governed by your active privilege ceiling.',
                    )}
                  </p>
                </div>
                <div className={styles.permissionGrid}>
                  {platformPermissions.map((perm) => {
                    const checked = hasWildcard || draftPermissions.has(perm.id);
                    const outOfCeiling = !callerCanGrant(perm.id);
                    const disabled = !canManageRoles || isImmutable || outOfCeiling || saving;
                    return (
                      <div key={perm.id} className={styles.permissionItem}>
                        <UICheckbox
                          checked={checked}
                          disabled={disabled}
                          onChange={(next) => togglePermission(perm.id, next)}
                        >
                          <span>{perm.title}</span>
                        </UICheckbox>
                        {perm.title !== perm.id && (
                          <span className={styles.monoCode} style={{ marginLeft: 24 }}>
                            {perm.id}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Plugin Tier-1 (Enabled / Hidden) & Tier-2 custom capabilities (S-402.1, S-403.1) */}
              <div className={styles.section}>
                <div>
                  <h3 className={styles.sectionTitle}>{t('admin.roles.pluginAccessTitle', undefined, 'Plugin access & capabilities')}</h3>
                  <p className={styles.sectionSubtitle}>
                    {t(
                      'admin.roles.pluginAccessHint',
                      undefined,
                      'Toggle per-plugin Enabled / Hidden perimeter access and granular plugin capabilities.',
                    )}
                  </p>
                </div>

                {plugins.length === 0 ? (
                  <UIEmptyState
                    title={t('admin.roles.noPluginsTitle', undefined, 'No plugins registered in catalog')}
                    description={t(
                      'admin.roles.noPluginsDescription',
                      undefined,
                      'Installed plugins automatically appear here with an Enabled / Hidden access toggle.',
                    )}
                  />
                ) : (
                  <div className={styles.pluginList}>
                    {plugins.map((plugin) => {
                      const isPluginEnabled =
                        hasWildcard || draftPermissions.has(plugin.accessPermissionId);
                      const hasOutOfCeilingGrantedCap = plugin.capabilities.some(
                        (cap) =>
                          draftPermissions.has(cap.permissionId) &&
                          !callerCanGrant(cap.permissionId),
                      );
                      const masterDisabled =
                        !canManageRoles ||
                        isImmutable ||
                        saving ||
                        !callerCanGrant(plugin.accessPermissionId) ||
                        (isPluginEnabled && hasOutOfCeilingGrantedCap);

                      return (
                        <div
                          key={plugin.pluginId}
                          className={styles.pluginBlock}
                          data-testid={`plugin-rbac-${plugin.pluginId}`}
                        >
                          <div className={styles.pluginRow}>
                            <div className={styles.pluginMeta}>
                              <span className={styles.pluginName}>{plugin.title}</span>
                              <span className={styles.monoCode}>{plugin.accessPermissionId}</span>
                            </div>

                            <div className={styles.pluginControls}>
                              <UITag variant={isPluginEnabled ? 'success' : 'neutral'}>
                                {isPluginEnabled
                                  ? t('admin.roles.pluginEnabled', undefined, 'Enabled')
                                  : t('admin.roles.pluginHidden', undefined, 'Hidden')}
                              </UITag>
                              <UISwitch
                                aria-label={t(
                                  'admin.roles.pluginAccessAria',
                                  { pluginId: plugin.pluginId },
                                  'Plugin access for {pluginId}',
                                )}
                                checked={isPluginEnabled}
                                disabled={masterDisabled}
                                onChange={(next) => togglePluginMasterAccess(plugin, next)}
                              />
                            </div>
                          </div>

                          {plugin.capabilities.length > 0 && (
                            <div
                              className={styles.capabilityList}
                              aria-label={t(
                                'admin.roles.pluginCapabilitiesAria',
                                { pluginId: plugin.pluginId },
                                'Capabilities for {pluginId}',
                              )}
                            >
                              {plugin.capabilities.map((cap) => {
                                const capChecked =
                                  hasWildcard || draftPermissions.has(cap.permissionId);
                                const capDisabled =
                                  !canManageRoles ||
                                  isImmutable ||
                                  saving ||
                                  !callerCanGrant(cap.permissionId) ||
                                  (!callerCanGrant(plugin.accessPermissionId) && !isPluginEnabled);
                                return (
                                  <div key={cap.permissionId} className={styles.capabilityItem}>
                                    <UICheckbox
                                      checked={capChecked}
                                      disabled={capDisabled}
                                      onChange={(next) =>
                                        togglePluginCapability(plugin, cap, next)
                                      }
                                    >
                                      <span>{cap.title}</span>{' '}
                                      <code className={styles.monoCode}>({cap.permissionId})</code>
                                    </UICheckbox>
                                    {cap.description && (
                                      <span className={styles.capabilityHint}>
                                        {cap.description}
                                      </span>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      <UIConfirmModal
        open={deleteConfirmOpen}
        title={
          selectedRole
            ? t('admin.roles.confirmDeleteTitle', { title: selectedRole.title }, 'Delete role "{title}"?')
            : t('admin.roles.confirmDeleteFallbackTitle', undefined, 'Delete role?')
        }
        description={t(
          'admin.roles.confirmDeleteDescription',
          undefined,
          'Bindings referencing this custom role will immediately lose its permissions.',
        )}
        confirmLabel={t('admin.roles.deleteRole', undefined, 'Delete role')}
        danger
        loading={deleting}
        onCancel={() => setDeleteConfirmOpen(false)}
        onConfirm={() => {
          void handleDelete();
        }}
      />
    </UIPage>
  );
}

export function AdminRolesPage() {
  return (
    <RequireAuth>
      <RolesMatrix />
    </RequireAuth>
  );
}
