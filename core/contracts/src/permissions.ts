/**
 * @module @kb-labs/core-contracts/permissions
 *
 * Canonical permission strings and plugin RBAC namespace helpers
 * (ADR-0020 CD-7, ADR-0063 §3–§5).
 *
 * Both the gateway (`requirePermission(...)`), plugin runtime (`ctx.caller`),
 * and Studio (`useCan(...)` / `usePermissions()`) import from this single
 * source of truth. Typos become compile errors instead of silent denies.
 *
 * Permissions are kept stable: renaming a value is a breaking change
 * because it appears in tokens, audit logs, and admin UIs. Add new
 * permissions instead of repurposing existing ones.
 */

/**
 * Canonical permission strings used across the platform.
 *
 * Naming: `<resource>:<verb>`. `verb` is one of `read` | `write` | a
 * resource-specific action.
 */
export const PERMISSIONS = Object.freeze({
  /** Read users in your tenant (admin UI list view). */
  USERS_READ: 'users:read',
  /** Modify users in your tenant (enable/disable/role change). */
  USERS_WRITE: 'users:write',
  /** Read pending invites for your tenant. */
  INVITES_READ: 'invites:read',
  /** Create / revoke invites for your tenant. */
  INVITES_WRITE: 'invites:write',
  /** Register a new machine client (host). Replaces the old public `/auth/register`. */
  MACHINE_REGISTER: 'machine:register',
  ANALYTICS_READ: 'analytics:read',
  ACTIVITY_READ: 'activity:read',
  ACTIVITY_PUBLISH: 'activity:publish',
  ACTIVITY_UPDATE: 'activity:update',
  ACTIVITY_ANSWER: 'activity:answer',
  ACTIVITY_CONTROL: 'activity:control',
  ACTIVITY_SUBSCRIBE: 'activity:subscribe',
  ACTIVITY_ADMIN: 'activity:admin',
  PROJECTS_READ: 'projects:read',
  PROJECTS_WRITE: 'projects:write',
  /** Read bounded project log aggregates without raw messages, fields or directory access. */
  PROJECT_LOG_SUMMARY_READ: 'project-log-summary:read',
  PLUGINS_READ: 'plugins:read',
  PLUGINS_WRITE: 'plugins:write',
  /** Read Marketplace catalog and installed package inventories in Studio/API. */
  MARKETPLACE_READ: 'marketplace:read',
  /** Grant or revoke administrative trust for side-loaded / untrusted Marketplace packages. */
  MARKETPLACE_TRUST: 'marketplace:trust',
  WORKFLOWS_READ: 'workflows:read',
  WORKFLOWS_WRITE: 'workflows:write',
  ACCOUNT_READ: 'account:read',
  ACCOUNT_WRITE: 'account:write',
  PLATFORM_SETTINGS_READ: 'platform-settings:read',
  PLATFORM_SETTINGS_WRITE: 'platform-settings:write',
  /** Apply platform updates and restart the installation (browser-operator only, ADR-0073). */
  PLATFORM_UPDATES_MANAGE: 'platform-updates:manage',
  /** Create, edit, and delete custom RBAC role definitions (ADR-0063). */
  IAM_ROLES_MANAGE: 'iam:roles:manage',
  /** Manage organization users, role bindings, and invitations (ADR-0063). */
  IAM_USERS_MANAGE: 'iam:users:manage',
  /** Configure external IdP group-to-role mappings (ADR-0063). */
  IAM_IDP_MAPPINGS_MANAGE: 'iam:idp-mappings:manage',
  /** Manage project membership policy, explicit exclusions, and project role bindings (ADR-0063). */
  PROJECT_MEMBERS_MANAGE: 'project:members:manage',
  /** Configure durable project-scoped cron and webhook AutomationGrants (ADR-0063). */
  PROJECT_AUTOMATIONS_MANAGE: 'project:automations:manage',
  /** Read installation-wide authentication provider metadata and health (ADR-0063, S-506). */
  AUTH_PROVIDERS_READ: 'auth:providers:read',
  /** Manage privileged installation-wide authentication providers (Owner step-up, ADR-0063). */
  AUTH_PROVIDERS_MANAGE: 'auth:providers:manage',
  /** Read platform-originated audit trail events in allowed org/project scope. */
  AUDIT_READ: 'audit:read',
  /** Read technical/operational logs in allowed org/project scope. */
  LOGS_READ: 'logs:read',
  /** Perform administrative mutations on Marketplace Registry (ADR-0063). */
  REGISTRY_ADMIN: 'registry:admin',
  /** Publish and manage own packages in Marketplace Registry (ADR-0063). */
  REGISTRY_PUBLISH: 'registry:publish',
  /**
   * Read quota policies, usage snapshots, receipts, and alerts in allowed scope (ADR-0076).
   * Installation-operator authority is intentionally NOT in tenant `PERMISSIONS`.
   */
  QUOTAS_READ: 'quotas:read',
  /**
   * Manage quota policies, overrides, boosts, reconciliation, and corrections in allowed scope (ADR-0076).
   * Does NOT implicitly grant `quotas:read` or `projects:write`.
   * Installation-operator authority is intentionally NOT in tenant `PERMISSIONS`.
   */
  QUOTAS_WRITE: 'quotas:write',
} as const);

/**
 * A canonical permission string.
 *
 * Use this anywhere you accept a permission value:
 *
 * ```ts
 * function requirePermission(p: Permission) { ... }
 * requirePermission(PERMISSIONS.USERS_WRITE); // ok
 * requirePermission('typo:write');            // compile error
 * ```
 */
export type Permission = typeof PERMISSIONS[keyof typeof PERMISSIONS];

/** Wildcard permission token granted only to `system:owner` and default `local` mode (Axis B). */
export const WILDCARD_PERMISSION = '*' as const;

const PLUGIN_CAPABILITY_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

const PLATFORM_PERMISSION_SET: ReadonlySet<string> = new Set<string>(
  Object.values(PERMISSIONS),
);

function createInvalidPermissionError(
  message: string,
  field = 'permissionId',
): Error & {
  code: 'KB_RUNTIME_INPUT_INVALID';
  httpStatus: 400;
  statusCode: 400;
  details: { field: string };
} {
  return Object.assign(new Error(message), {
    name: 'PermissionResolutionError',
    code: 'KB_RUNTIME_INPUT_INVALID' as const,
    httpStatus: 400 as const,
    statusCode: 400 as const,
    details: { field },
  });
}

/** Synthesize the Tier-1 platform-enforced binary perimeter permission ID for a plugin. */
export function pluginAccessPermissionId(pluginId: string): string {
  if (typeof pluginId !== 'string' || pluginId.trim() === '' || pluginId !== pluginId.trim()) {
    throw createInvalidPermissionError('Plugin ID must be a non-empty trimmed string.', 'pluginId');
  }
  return `plugin:${pluginId}:access`;
}

/** Synthesize a Tier-2 granular capability permission ID for a plugin. */
export function pluginCapabilityPermissionId(pluginId: string, slug: string): string {
  if (typeof pluginId !== 'string' || pluginId.trim() === '' || pluginId !== pluginId.trim()) {
    throw createInvalidPermissionError('Plugin ID must be a non-empty trimmed string.', 'pluginId');
  }
  if (typeof slug !== 'string' || !PLUGIN_CAPABILITY_SLUG_PATTERN.test(slug)) {
    throw createInvalidPermissionError(
      `Invalid plugin capability slug "${String(slug)}".`,
      'slug',
    );
  }
  return `plugin:${pluginId}:${slug}`;
}

/** Return true if `id` is one of the canonical platform `PERMISSIONS` values. */
export function isPlatformPermissionId(id: string): id is Permission {
  return PLATFORM_PERMISSION_SET.has(id);
}

/**
 * Resolve a plugin-authored permission check argument against `selfPluginId` (ADR-0063 §5.2).
 *
 * - Rejects empty strings and wildcard `'*'` with `KB_RUNTIME_INPUT_INVALID`.
 * - For `plugin:<targetPluginId>:<slug>`: enforces `<targetPluginId> === selfPluginId` and valid
 *   `<slug>`, rejecting cross-plugin namespace checks (`S-403.3`).
 * - For other colon-qualified IDs: allows canonical platform `PERMISSIONS`, rejecting unknown or
 *   reserved unprefixed namespaces.
 * - For short slugs (e.g. `'force-push'`): validates slug syntax and expands to
 *   `plugin:<selfPluginId>:<slug>`.
 */
export function resolvePluginPermissionId(
  selfPluginId: string,
  permissionId: string,
): string {
  if (
    typeof selfPluginId !== 'string' ||
    selfPluginId.trim() === '' ||
    selfPluginId !== selfPluginId.trim() ||
    selfPluginId.includes(':')
  ) {
    throw createInvalidPermissionError(
      'selfPluginId must be a valid non-empty plugin identifier.',
      'selfPluginId',
    );
  }

  if (
    typeof permissionId !== 'string' ||
    permissionId.trim() === '' ||
    permissionId !== permissionId.trim() ||
    permissionId === WILDCARD_PERMISSION
  ) {
    throw createInvalidPermissionError(
      `Invalid permission check input "${String(permissionId)}".`,
    );
  }

  if (permissionId.startsWith('plugin:')) {
    const rest = permissionId.slice('plugin:'.length);
    const sepIndex = rest.indexOf(':');
    if (sepIndex <= 0 || rest.indexOf(':', sepIndex + 1) !== -1) {
      throw createInvalidPermissionError(
        `Malformed plugin permission identifier "${permissionId}".`,
      );
    }
    const targetPluginId = rest.slice(0, sepIndex);
    const slug = rest.slice(sepIndex + 1);
    if (targetPluginId !== selfPluginId) {
      throw createInvalidPermissionError(
        `Plugin "${selfPluginId}" cannot check foreign plugin permission "${permissionId}".`,
      );
    }
    if (!slug || !PLUGIN_CAPABILITY_SLUG_PATTERN.test(slug)) {
      throw createInvalidPermissionError(
        `Invalid capability slug in "${permissionId}".`,
      );
    }
    return permissionId;
  }

  if (permissionId.includes(':')) {
    if (isPlatformPermissionId(permissionId)) {
      return permissionId;
    }
    throw createInvalidPermissionError(
      `Unknown or reserved permission namespace "${permissionId}".`,
    );
  }

  if (!PLUGIN_CAPABILITY_SLUG_PATTERN.test(permissionId)) {
    throw createInvalidPermissionError(
      `Invalid plugin capability slug "${permissionId}".`,
    );
  }

  return `plugin:${selfPluginId}:${permissionId}`;
}

/**
 * Evaluate whether `granted` satisfies `requiredPermission`.
 *
 * When `selfPluginId` is supplied, `resolvePluginPermissionId` runs BEFORE checking wildcard `'*'`
 * so malformed or cross-plugin checks fail closed with `KB_RUNTIME_INPUT_INVALID` even in `local`
 * mode (`S-403.3`, `S-403.5`).
 */
export function permissionSetAllows(
  granted: Iterable<string>,
  requiredPermission: string,
  selfPluginId?: string,
): boolean {
  const target =
    selfPluginId !== undefined
      ? resolvePluginPermissionId(selfPluginId, requiredPermission)
      : requiredPermission;

  if (typeof target !== 'string' || target.trim() === '' || target === WILDCARD_PERMISSION) {
    throw createInvalidPermissionError(
      `Invalid required permission "${String(requiredPermission)}".`,
    );
  }

  if (granted instanceof Set) {
    const set = granted as ReadonlySet<string>;
    return set.has(WILDCARD_PERMISSION) || set.has(target);
  }

  for (const entry of granted) {
    if (entry === WILDCARD_PERMISSION || entry === target) {
      return true;
    }
  }
  return false;
}
