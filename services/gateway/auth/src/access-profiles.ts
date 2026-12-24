/**
 * @module @kb-labs/gateway-auth/access-profiles
 *
 * Server-side token access profile presets and informational token purpose tags
 * for scoped personal access tokens (`S-103.9`, `S-253.6`, ADR-0063).
 *
 * Profiles expand to an explicit snapshot of `allowedPermissions` (or `null` for `all`)
 * at token creation time so later edits to a custom role never widen already-issued tokens.
 */

import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';

export const TOKEN_PURPOSES = ['ci', 'mcp', 'agent', 'cli'] as const;
export type TokenPurpose = (typeof TOKEN_PURPOSES)[number];

export const BUILTIN_ACCESS_PROFILE_IDS = ['all', 'read-only', 'dev', 'ci'] as const;
export type BuiltinAccessProfileId = (typeof BUILTIN_ACCESS_PROFILE_IDS)[number];

export interface AccessProfileDescriptor {
  readonly id: BuiltinAccessProfileId;
  readonly label: string;
  readonly description: string;
  /** `null` means unconstrained within the owner's live permissions. */
  readonly permissions: readonly string[] | null;
}

export const BUILTIN_ACCESS_PROFILES: readonly AccessProfileDescriptor[] = Object.freeze([
  {
    id: 'all',
    label: 'All',
    description: 'Uses all live permissions currently granted to your account.',
    permissions: null,
  },
  {
    id: 'read-only',
    label: 'Read-only',
    description: 'Read projects, plugins, workflows, and activity without mutations.',
    permissions: Object.freeze([
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.PLUGINS_READ,
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.ACTIVITY_READ,
    ]),
  },
  {
    id: 'dev',
    label: 'Developer',
    description: 'Read/write workflows and activity updates alongside project and plugin reads.',
    permissions: Object.freeze([
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.PLUGINS_READ,
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.WORKFLOWS_WRITE,
      PERMISSIONS.ACTIVITY_READ,
      PERMISSIONS.ACTIVITY_PUBLISH,
      PERMISSIONS.ACTIVITY_UPDATE,
    ]),
  },
  {
    id: 'ci',
    label: 'CI',
    description: 'Automated workflow execution, activity publishing, and project reads.',
    permissions: Object.freeze([
      PERMISSIONS.PROJECTS_READ,
      PERMISSIONS.PLUGINS_READ,
      PERMISSIONS.WORKFLOWS_READ,
      PERMISSIONS.WORKFLOWS_WRITE,
      PERMISSIONS.ACTIVITY_PUBLISH,
      PERMISSIONS.ACTIVITY_UPDATE,
    ]),
  },
]);

const BUILTIN_PROFILE_MAP = new Map<string, AccessProfileDescriptor>(
  BUILTIN_ACCESS_PROFILES.map((profile) => [profile.id, profile]),
);

const TOKEN_PURPOSE_SET = new Set<string>(TOKEN_PURPOSES);

export function isValidTokenPurpose(value: unknown): value is TokenPurpose {
  return typeof value === 'string' && TOKEN_PURPOSE_SET.has(value);
}

export interface ResolveTokenPermissionsInputOptions {
  readonly profile?: unknown;
  readonly allowedPermissions?: unknown;
  readonly resolveRolePermissions?: (roleId: string) => Promise<readonly string[] | null>;
}

export type ResolveTokenPermissionsResult =
  | {
      readonly ok: true;
      readonly profileId?: string;
      readonly allowedPermissions?: string[] | null;
    }
  | {
      readonly ok: false;
      readonly field: 'profile' | 'allowedPermissions';
      readonly message: string;
    };

/**
 * Resolve `profile` vs `allowedPermissions` deterministically on the server.
 *
 * - Rejects passing both `profile` and non-undefined `allowedPermissions`.
 * - Rejects unknown profile IDs and wildcard `*` permissions/roles.
 * - Preserves `allowedPermissions: []` as explicit zero authority.
 * - Expands `all` to `null` (owner's live authority).
 */
export async function resolveTokenPermissionsInput(
  options: ResolveTokenPermissionsInputOptions,
): Promise<ResolveTokenPermissionsResult> {
  const { profile, allowedPermissions, resolveRolePermissions } = options;
  const hasProfile = profile !== undefined && profile !== null;
  const hasExplicitPermissions = allowedPermissions !== undefined;

  if (hasProfile && hasExplicitPermissions) {
    return {
      ok: false,
      field: 'profile',
      message: 'Provide either profile or allowedPermissions, not both.',
    };
  }

  if (hasProfile) {
    if (typeof profile !== 'string' || !profile.trim()) {
      return {
        ok: false,
        field: 'profile',
        message: 'profile must be a non-empty string.',
      };
    }
    const trimmed = profile.trim();
    const builtin = BUILTIN_PROFILE_MAP.get(trimmed);
    if (builtin) {
      return {
        ok: true,
        profileId: builtin.id,
        allowedPermissions: builtin.permissions === null ? null : [...builtin.permissions],
      };
    }
    if (trimmed.startsWith('role:')) {
      const roleId = trimmed.slice('role:'.length).trim();
      if (!roleId || !resolveRolePermissions) {
        return {
          ok: false,
          field: 'profile',
          message: `Unknown access profile "${trimmed}".`,
        };
      }
      const rolePermissions = await resolveRolePermissions(roleId);
      if (!rolePermissions) {
        return {
          ok: false,
          field: 'profile',
          message: `Unknown role profile "${trimmed}".`,
        };
      }
      if (rolePermissions.some((perm) => perm.trim() === WILDCARD_PERMISSION)) {
        return {
          ok: false,
          field: 'profile',
          message: `Role profile "${trimmed}" contains wildcard permissions and cannot be used for a scoped PAT snapshot.`,
        };
      }
      return {
        ok: true,
        profileId: trimmed,
        allowedPermissions: [...new Set(rolePermissions.map((perm) => perm.trim()).filter(Boolean))],
      };
    }
    return {
      ok: false,
      field: 'profile',
      message: `Unknown access profile "${trimmed}". Use all, read-only, dev, ci, or role:<roleId>.`,
    };
  }

  if (allowedPermissions === undefined) {
    return { ok: true };
  }
  if (allowedPermissions === null) {
    return { ok: true, allowedPermissions: null };
  }
  if (
    !Array.isArray(allowedPermissions) ||
    allowedPermissions.some(
      (p) => typeof p !== 'string' || !p.trim() || p.trim() === WILDCARD_PERMISSION,
    )
  ) {
    return {
      ok: false,
      field: 'allowedPermissions',
      message: 'allowedPermissions must be an array of explicit non-wildcard permission IDs.',
    };
  }
  return {
    ok: true,
    allowedPermissions: [...new Set(allowedPermissions.map((p) => p.trim()))],
  };
}
