/**
 * Browser-safe plugin permission resolution for `@kb-labs/studio-hooks` (ADR-0063 §5.2).
 *
 * Kept separate from the root `@kb-labs/plugin-contracts` runtime barrel because
 * `@kb-labs/plugin-contracts`'s main bundle pulls Node-only modules (`async_hooks`,
 * `child_process`, `fs`) that break Rspack browser builds in Studio and federated plugins.
 * Verified for 1-to-1 behavioral parity against `permissionSetAllows` in Vitest.
 */

const WILDCARD_PERMISSION = '*';
const PLUGIN_CAPABILITY_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

const PLATFORM_PERMISSION_SET: ReadonlySet<string> = new Set<string>([
  'users:read',
  'users:write',
  'invites:read',
  'invites:write',
  'machine:register',
  'analytics:read',
  'activity:read',
  'activity:publish',
  'activity:update',
  'activity:answer',
  'activity:control',
  'activity:subscribe',
  'activity:admin',
  'projects:read',
  'projects:write',
  'plugins:read',
  'plugins:write',
  'workflows:read',
  'workflows:write',
  'account:read',
  'account:write',
  'platform-settings:read',
  'platform-settings:write',
  'iam:roles:manage',
  'iam:users:manage',
  'iam:idp-mappings:manage',
  'project:members:manage',
  'project:automations:manage',
  'auth:providers:manage',
  'registry:admin',
]);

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

export function resolveBrowserPluginPermissionId(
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
    if (PLATFORM_PERMISSION_SET.has(permissionId)) {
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

export function browserPermissionSetAllows(
  granted: ReadonlySet<string>,
  requiredPermission: string,
  selfPluginId?: string,
): boolean {
  const target =
    selfPluginId !== undefined
      ? resolveBrowserPluginPermissionId(selfPluginId, requiredPermission)
      : requiredPermission;

  if (typeof target !== 'string' || target.trim() === '' || target === WILDCARD_PERMISSION) {
    throw createInvalidPermissionError(
      `Invalid required permission "${String(requiredPermission)}".`,
    );
  }

  return granted.has(WILDCARD_PERMISSION) || granted.has(target);
}
