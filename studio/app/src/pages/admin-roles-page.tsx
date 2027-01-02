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
  UICard,
  UICheckbox,
  UIConfirmModal,
  UIEmptyState,
  UIField,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISkeletonTable,
  UISpace,
  UIStatusMark,
  UISwitch,
  UITag,
  UIText,
  UITooltip,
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
  scope?: 'organization' | 'project' | 'self';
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
    string | { id: string; title?: string; description?: string; scope?: 'organization' | 'project' | 'self' }
  >;
  plugins?: ReadonlyArray<{
    pluginId: string;
    title?: string;
    displayName?: string;
    accessPermissionId?: string;
    capabilities?: readonly RawCatalogPluginCapability[];
  }>;
}

const HUMANIZED_PLATFORM_PERMISSION_TITLES: Readonly<Record<string, { en: string; ru: string }>> = {
  'marketplace:read': { en: 'Browse Marketplace', ru: 'Просмотр Маркетплейса' },
  'marketplace:trust': { en: 'Manage Marketplace trust', ru: 'Управление доверием Маркетплейса' },
};

function normalizePlatformPermissions(
  raw: RawCatalogResponse['platformPermissions'],
  locale: 'en' | 'ru' = 'en',
): CatalogPlatformPermission[] {
  const source = raw && raw.length > 0 ? raw : Object.values(PERMISSIONS);
  return source.map((entry) => {
    const id = typeof entry === 'string' ? entry : entry.id;
    const rawTitle = typeof entry === 'string' ? entry : (entry.title ?? entry.id);
    const humanized = HUMANIZED_PLATFORM_PERMISSION_TITLES[id];
    const title = rawTitle === id && humanized ? humanized[locale] : rawTitle;
    return {
      id,
      title,
      ...(typeof entry === 'string'
        ? {}
        : {
            description: entry.description,
            ...(entry.scope ? { scope: entry.scope } : {}),
          }),
    };
  });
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

type PermissionDomainKey =
  | 'projects'
  | 'workflows'
  | 'platform'
  | 'iam'
  | 'account'
  | 'plugins'
  | 'other';

const DOMAIN_ORDER: readonly PermissionDomainKey[] = [
  'projects',
  'workflows',
  'plugins',
  'platform',
  'iam',
  'account',
  'other',
];

function classifyPermissionDomain(permissionId: string): PermissionDomainKey {
  if (
    permissionId.startsWith('projects:') ||
    permissionId.startsWith('project:') ||
    permissionId.startsWith('project-log-summary:')
  ) {
    return 'projects';
  }
  if (permissionId.startsWith('workflows:') || permissionId.startsWith('workflow:')) {
    return 'workflows';
  }
  if (
    permissionId.startsWith('plugins:') ||
    permissionId.startsWith('marketplace:') ||
    permissionId.startsWith('registry:')
  ) {
    return 'plugins';
  }
  if (
    permissionId.startsWith('platform:') ||
    permissionId.startsWith('platform-settings:') ||
    permissionId.startsWith('platform-updates:') ||
    permissionId.startsWith('quotas:') ||
    permissionId.startsWith('observability:') ||
    permissionId.startsWith('analytics:') ||
    permissionId.startsWith('activity:') ||
    permissionId.startsWith('machine:') ||
    permissionId.startsWith('logs:') ||
    permissionId.startsWith('audit:')
  ) {
    return 'platform';
  }
  if (
    permissionId.startsWith('users:') ||
    permissionId.startsWith('invites:') ||
    permissionId.startsWith('iam:') ||
    permissionId.startsWith('auth:') ||
    permissionId.startsWith('groups:')
  ) {
    return 'iam';
  }
  if (
    permissionId.startsWith('account:') ||
    permissionId.startsWith('tokens:') ||
    permissionId.startsWith('sessions:')
  ) {
    return 'account';
  }
  return 'other';
}

// ── Inner Matrix Component ────────────────────────────────────────────────────

function RolesMatrix() {
  const auth = useAuth();
  const { locale, t } = useLocale();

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
  const editorSectionRef = React.useRef<HTMLElement | null>(null);

  // Draft fields for either editing `selectedRole` or creating a new custom role
  const [draftTitle, setDraftTitle] = React.useState('');
  const [draftSlug, setDraftSlug] = React.useState('');
  const [slugTouched, setSlugTouched] = React.useState(false);
  const [draftDescription, setDraftDescription] = React.useState('');
  const [draftScope, setDraftScope] = React.useState<'organization' | 'project'>('project');
  const [draftPermissions, setDraftPermissions] = React.useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = React.useState('');
  const [visibilityFilter, setVisibilityFilter] = React.useState<'all' | 'enabled'>('all');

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
        setPlatformPermissions(normalizePlatformPermissions(catalogRes?.platformPermissions, locale === 'ru' ? 'ru' : 'en'));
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

  const isLocalMode = auth.status === 'authenticated' && auth.user.accessMode === 'local';
  const isImmutable = Boolean(
    !creatingNew &&
      selectedRole &&
      (selectedRole.immutablePermissions ||
        (isLocalMode && selectedRole.builtIn) ||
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
    window.requestAnimationFrame(() => {
      editorSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
    setDraftPermissions(new Set());
    setSearchQuery('');
    setVisibilityFilter('all');
  };

  const duplicateSelectedRole = (role: RoleRecord) => {
    setError(null);
    setStatusMessage(null);
    setCreatingNew(true);
    setSelectedRoleId(null);
    setDraftTitle(
      t('admin.roles.duplicateCopySuffix', { title: role.title }, '{title} (copy)'),
    );
    setDraftSlug(slugifyRoleTitle(`${role.slug}-custom`));
    setSlugTouched(false);
    setDraftDescription(role.description ?? '');
    setDraftScope(role.scope);
    setDraftPermissions(
      new Set(
        role.permissions.filter((perm) => perm !== WILDCARD_PERMISSION && callerCanGrant(perm)),
      ),
    );
    setSearchQuery('');
    setVisibilityFilter('all');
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

  const formatPermissionTitle = (perm: CatalogPlatformPermission): string => {
    if (perm.title && perm.title !== perm.id) {
      return perm.title;
    }
    return t(`admin.roles.permissions.${perm.id}`, undefined, perm.id);
  };

  const formatRoleDescription = (role: RoleRecord | undefined): string | undefined => {
    if (!role) {
      return undefined;
    }
    if (role.builtIn) {
      const translated = t(
        `admin.roles.builtInDescriptions.${role.slug}`,
        undefined,
        role.description ?? '',
      );
      return translated || undefined;
    }
    return role.description;
  };

  const domainLabel = (domain: PermissionDomainKey): string => {
    switch (domain) {
      case 'projects': return t('admin.roles.domainProjects', undefined, 'Projects');
      case 'workflows': return t('admin.roles.domainWorkflows', undefined, 'Workflows');
      case 'plugins': return t('admin.roles.domainPlugins', undefined, 'Plugins & marketplace');
      case 'platform': return t('admin.roles.domainPlatform', undefined, 'Platform & observability');
      case 'iam': return t('admin.roles.domainIam', undefined, 'Users & access');
      case 'account': return t('admin.roles.domainAccount', undefined, 'Account & tokens');
      default: return t('admin.roles.domainOther', undefined, 'Other');
    }
  };

  const projectRoles = roles.filter((r) => r.scope === 'project');
  const orgRoles = roles.filter((r) => r.scope === 'organization');
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const grantedPlatformCount = platformPermissions.filter(
    (p) => hasWildcard || draftPermissions.has(p.id),
  ).length;
  const grantedPluginsCount = plugins.filter(
    (p) => hasWildcard || draftPermissions.has(p.accessPermissionId),
  ).length;
  const grantedTotalCount = grantedPlatformCount + grantedPluginsCount;

  const filteredPlatformPermissions = platformPermissions.filter((perm) => {
    const checked = hasWildcard || draftPermissions.has(perm.id);
    if (visibilityFilter === 'enabled' && !checked) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return (
      formatPermissionTitle(perm).toLowerCase().includes(normalizedQuery) ||
      perm.id.toLowerCase().includes(normalizedQuery)
    );
  });

  const groupedPlatformPermissions = DOMAIN_ORDER.map((domain) => {
    const items = filteredPlatformPermissions.filter(
      (perm) => classifyPermissionDomain(perm.id) === domain,
    );
    const totalInDomain = platformPermissions.filter(
      (perm) => classifyPermissionDomain(perm.id) === domain,
    );
    const enabledInDomain = totalInDomain.filter(
      (perm) => hasWildcard || draftPermissions.has(perm.id),
    ).length;
    return { domain, items, enabled: enabledInDomain, total: totalInDomain.length };
  }).filter((group) => group.items.length > 0);

  const filteredPlugins = plugins.filter((plugin) => {
    const isEnabled = hasWildcard || draftPermissions.has(plugin.accessPermissionId);
    const hasEnabledCap = plugin.capabilities.some(
      (cap) => hasWildcard || draftPermissions.has(cap.permissionId),
    );
    if (visibilityFilter === 'enabled' && !isEnabled && !hasEnabledCap) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    if (
      plugin.title.toLowerCase().includes(normalizedQuery) ||
      plugin.pluginId.toLowerCase().includes(normalizedQuery) ||
      plugin.accessPermissionId.toLowerCase().includes(normalizedQuery)
    ) {
      return true;
    }
    return plugin.capabilities.some(
      (cap) =>
        cap.title.toLowerCase().includes(normalizedQuery) ||
        cap.permissionId.toLowerCase().includes(normalizedQuery),
    );
  });

  const renderRoleGroup = (label: string, items: RoleRecord[]) => {
    if (items.length === 0) {
      return null;
    }
    return (
      <div className={styles.roleGroup}>
        <div className={styles.roleGroupHeader}>
          <span>{label}</span>
          <span>{items.length}</span>
        </div>
        <ul className={styles.roleList}>
          {items.map((role) => {
            const active = !creatingNew && role.roleId === selectedRole?.roleId;
            const roleLocked =
              role.immutablePermissions ||
              (isLocalMode && role.builtIn) ||
              role.slug === 'system:owner' ||
              role.permissions.includes(WILDCARD_PERMISSION);
            const permSummary = role.permissions.includes(WILDCARD_PERMISSION)
              ? t('admin.roles.allPermissions', undefined, 'All permissions')
              : t('admin.roles.permsCount', { count: role.permissions.length }, '{count} perms');
            const originLabel = role.builtIn
              ? t('admin.roles.builtInBadge', undefined, 'Built-in')
              : t('admin.roles.customBadge', undefined, 'Custom');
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
                    {roleLocked && (
                      <UITooltip title={t('admin.roles.readOnlyBadge', undefined, 'Read-only')}>
                        <span className={styles.roleLockIcon}>
                          <UIIcon name="lock" />
                        </span>
                      </UITooltip>
                    )}
                  </span>
                  <span className={styles.roleMeta}>
                    <span>{permSummary}</span>
                    <span>·</span>
                    <span>{originLabel}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <UIPage width="default">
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
        <div className={styles.sectionGap}>
          <UIAlert variant="error" message={error} showIcon />
        </div>
      )}
      {statusMessage && (
        <div className={styles.sectionGap} role="status">
          <UIAlert variant="success" message={statusMessage} showIcon />
        </div>
      )}

      {loading ? (
        <UISkeletonTable columns={['1.5fr', '2fr', '100px', '100px']} rows={5} />
      ) : (
        <div className={styles.layout}>
          {/* Left role directory */}
          <aside className={styles.roleSidebar} aria-label={t('admin.roles.directoryAria', undefined, 'Roles directory')}>
            <UICard className={styles.roleListCard} styles={{ body: { padding: 0 } }}>
              {roles.length === 0 && !creatingNew ? (
                <div className={styles.cardBodyPad}>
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
                <>
                  {renderRoleGroup(
                    t('admin.roles.groupProjectRoles', undefined, 'Project roles'),
                    projectRoles,
                  )}
                  {renderRoleGroup(
                    t('admin.roles.groupOrgRoles', undefined, 'Organization roles'),
                    orgRoles,
                  )}
                </>
              )}
            </UICard>
          </aside>

          {/* Right permission matrix */}
          {(creatingNew || selectedRole) && (
            <section
              ref={editorSectionRef}
              className={styles.matrixSection}
              aria-label={
                creatingNew
                  ? t('admin.roles.createAria', undefined, 'Create custom role')
                  : t('admin.roles.editAria', { title: selectedRole?.title ?? '' }, 'Edit role {title}')
              }
            >
              <UICard size="lg" className={styles.matrixCard}>
                <div
                  className={[
                    styles.matrixCardBody,
                    !isImmutable && styles.matrixEditable,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
              <div className={styles.matrixHeader}>
                <div className={styles.matrixHeaderTop}>
                  <div className={styles.roleHeadingBlock}>
                    <div className={styles.roleHeadingRow}>
                      <h2 className={styles.roleHeading}>
                        {creatingNew ? t('admin.roles.newCustomRole', undefined, 'New custom role') : selectedRole?.title}
                      </h2>
                      {!creatingNew && selectedRole && (
                        <UITag variant="neutral">{roleScopeLabel(selectedRole.scope)}</UITag>
                      )}
                      {isImmutable && (
                        <UITag variant="neutral">
                          <UIIcon name="lock" /> {t('admin.roles.readOnlyBadge', undefined, 'Read-only')}
                        </UITag>
                      )}
                    </div>
                  </div>

                  <UISpace size="small" wrap className={styles.headerActions}>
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
                    {!creatingNew && selectedRole && canManageRoles && (
                      <UIButton
                        disabled={saving}
                        onClick={() => duplicateSelectedRole(selectedRole)}
                      >
                        {t('admin.roles.duplicateRole', undefined, 'Duplicate')}
                      </UIButton>
                    )}
                    {!creatingNew && selectedRole && !selectedRole.builtIn && !isImmutable && canManageRoles && (
                      <span className={styles.inlineDivider}>
                        <UIButton
                          danger
                          disabled={saving || deleting}
                          onClick={() => setDeleteConfirmOpen(true)}
                        >
                          {t('admin.roles.deleteRole', undefined, 'Delete role')}
                        </UIButton>
                      </span>
                    )}
                    {canManageRoles && (
                      <UIButton
                        variant={isImmutable ? 'default' : 'primary'}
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

                <div className={styles.roleHeaderMeta}>
                  {!creatingNew && isImmutable && formatRoleDescription(selectedRole) && (
                    <p className={styles.roleDescription}>{formatRoleDescription(selectedRole)}</p>
                  )}
                  {isImmutable ? (
                    <UIAlert
                      className={styles.readOnlyBanner}
                      variant="info"
                      showIcon
                      icon={<UIIcon name="lock" />}
                      message={
                        isLocalMode &&
                        selectedRole?.builtIn &&
                        !selectedRole.immutablePermissions &&
                        selectedRole.slug !== 'system:owner'
                          ? t(
                              'admin.roles.builtInLocalImmutableHint',
                              undefined,
                              'Built-in roles cannot be edited directly. Duplicate this role to customize its permissions.',
                            )
                          : t(
                              'admin.roles.ownerImmutableHint',
                              undefined,
                              'The owner role always has full access and cannot be edited.',
                            )
                      }
                    />
                  ) : (
                    <p className={styles.roleSubMeta}>
                      {creatingNew
                        ? t(
                            'admin.roles.createHint',
                            undefined,
                            'Choose a scope and select from the permissions available to your account.',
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
                  )}
                </div>
              </div>

              {/* Editable metadata inputs (hidden on read-only roles to remove disabled-input clutter) */}
              {(creatingNew || !isImmutable) && (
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
                              if (val === 'project') {
                                const orgOnlyIds = new Set(
                                  platformPermissions
                                    .filter((p) => p.scope === 'organization')
                                    .map((p) => p.id),
                                );
                                if (orgOnlyIds.size > 0) {
                                  setDraftPermissions((prev) => {
                                    const next = new Set(prev);
                                    for (const orgId of orgOnlyIds) {
                                      next.delete(orgId);
                                    }
                                    return next;
                                  });
                                }
                              }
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
              )}

              {/* Compact filter & summary bar */}
              <div className={styles.filterBar}>
                <div className={styles.filterControls}>
                  <div className={styles.searchBox}>
                    <UIInput
                      allowClear
                      value={searchQuery}
                      onChange={setSearchQuery}
                      placeholder={t('admin.roles.searchPlaceholder', undefined, 'Filter permissions and plugins…')}
                      aria-label={t('admin.roles.searchPlaceholder', undefined, 'Filter permissions and plugins…')}
                    />
                  </div>
                  <UISegmented
                    value={visibilityFilter}
                    onChange={(value) => setVisibilityFilter(value === 'enabled' ? 'enabled' : 'all')}
                    options={[
                      { value: 'all', label: t('admin.roles.filterAll', undefined, 'All') },
                      {
                        value: 'enabled',
                        label: t('admin.roles.filterEnabled', { count: grantedTotalCount }, 'Granted ({count})'),
                      },
                    ]}
                  />
                </div>
                <div className={styles.summaryStrip}>
                  <span>
                    {t(
                      'admin.roles.summaryPlatform',
                      { enabled: grantedPlatformCount, total: platformPermissions.length },
                      'Platform {enabled}/{total}',
                    )}
                  </span>
                  <span>
                    {t(
                      'admin.roles.summaryPlugins',
                      { enabled: grantedPluginsCount, total: plugins.length },
                      'Plugins {enabled}/{total}',
                    )}
                  </span>
                </div>
              </div>

              {/* Domain-grouped platform permissions */}
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <div>
                    <div className={styles.sectionTitleRow}>
                      <h3 className={styles.sectionTitle}>{t('admin.roles.platformPermissionsTitle', undefined, 'Platform permissions')}</h3>
                    </div>
                    <p className={styles.sectionSubtitle}>
                      {t(
                        'admin.roles.platformPermissionsHint',
                        undefined,
                        'Access to projects, workflows, settings, and administration.',
                      )}
                    </p>
                  </div>
                  <span className={styles.sectionCount}>
                    {grantedPlatformCount}/{platformPermissions.length}
                  </span>
                </div>

                {groupedPlatformPermissions.length === 0 ? (
                  <p className={styles.emptyFilter}>
                    {t('admin.roles.noMatches', undefined, 'No permissions match the current filter.')}
                  </p>
                ) : (
                  <div className={styles.domainGroups}>
                    {groupedPlatformPermissions.map((group) => (
                      <div key={group.domain} className={styles.domainGroup}>
                        <div className={styles.domainGroupHeader}>
                          <span>{domainLabel(group.domain)}</span>
                          <span>{group.enabled}/{group.total}</span>
                        </div>
                        <div className={styles.permissionGrid}>
                          {group.items.map((perm) => {
                            const activeRoleScope = creatingNew
                              ? draftScope
                              : selectedRole?.scope ?? 'project';
                            const checked = hasWildcard || draftPermissions.has(perm.id);
                            const outOfCeiling = !callerCanGrant(perm.id);
                            const outOfRoleScope =
                              activeRoleScope === 'project' && perm.scope === 'organization';
                            const ownerExclusive =
                              perm.id === PERMISSIONS.AUTH_PROVIDERS_MANAGE &&
                              selectedRole?.slug !== 'system:owner';
                            const disabled =
                              !canManageRoles ||
                              isImmutable ||
                              outOfCeiling ||
                              outOfRoleScope ||
                              ownerExclusive ||
                              saving;
                            const displayTitle = formatPermissionTitle(perm);
                            return (
                              <div key={perm.id} className={styles.permissionRow}>
                                <UICheckbox
                                  checked={checked}
                                  readOnly={isImmutable}
                                  disabled={!isImmutable && disabled}
                                  description={
                                    <UIText mono size="xs" color="tertiary" className={styles.permCode}>
                                      {perm.id}
                                    </UIText>
                                  }
                                  onChange={(next) => togglePermission(perm.id, next)}
                                >
                                  {displayTitle}
                                </UICheckbox>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Plugin Tier-1 (Enabled / Hidden) & Tier-2 custom capabilities (S-402.1, S-403.1) */}
              <div className={styles.section}>
                <div className={styles.sectionHeader}>
                  <div>
                    <div className={styles.sectionTitleRow}>
                      <h3 className={styles.sectionTitle}>{t('admin.roles.pluginAccessTitle', undefined, 'Plugin access & capabilities')}</h3>
                    </div>
                    <p className={styles.sectionSubtitle}>
                      {t(
                        'admin.roles.pluginAccessHint',
                        undefined,
                        'Choose which plugins and actions are available to this role.',
                      )}
                    </p>
                  </div>
                  <span className={styles.sectionCount}>
                    {grantedPluginsCount}/{plugins.length}
                  </span>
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
                ) : filteredPlugins.length === 0 ? (
                  <p className={styles.emptyFilter}>
                    {t('admin.roles.noPluginMatches', undefined, 'No plugins match the current filter.')}
                  </p>
                ) : (
                  <div className={styles.pluginList}>
                    {filteredPlugins.map((plugin) => {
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
                              <span
                                className={
                                  isPluginEnabled ? styles.pluginName : styles.pluginNameMuted
                                }
                              >
                                {plugin.title}
                              </span>
                              {plugin.title !== plugin.pluginId && (
                                <UIText variant="code" color="tertiary">{plugin.pluginId}</UIText>
                              )}
                            </div>

                            <div className={styles.pluginControls}>
                              <UIStatusMark
                                tone={isPluginEnabled ? 'success' : 'default'}
                                muted={!isPluginEnabled}
                                label={
                                  isPluginEnabled
                                    ? t('admin.roles.pluginEnabled', undefined, 'Enabled')
                                    : t('admin.roles.pluginHidden', undefined, 'Hidden')
                                }
                              />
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
                                    <div className={styles.capabilityRow}>
                                      <UICheckbox
                                        checked={capChecked}
                                        readOnly={isImmutable}
                                        disabled={!isImmutable && capDisabled}
                                        description={
                                          <>
                                            <UIText mono size="xs" color="tertiary" className={styles.permCode}>
                                              {cap.permissionId}
                                            </UIText>
                                            {cap.description && (
                                              <span className={styles.capabilityHint}>
                                                {cap.description}
                                              </span>
                                            )}
                                          </>
                                        }
                                        onChange={(next) =>
                                          togglePluginCapability(plugin, cap, next)
                                        }
                                      >
                                        {cap.title}
                                      </UICheckbox>
                                    </div>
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
                </div>
              </UICard>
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
          'Users and tokens assigned this role will immediately lose its permissions.',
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
