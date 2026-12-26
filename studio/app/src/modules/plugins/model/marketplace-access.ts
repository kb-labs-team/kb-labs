import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { AuthState } from '@/auth/auth-provider';
import { getKindDescriptor, type PackageKind } from './marketplace-catalog';

export function canManagePackage(auth: AuthState, kind: PackageKind): boolean {
  return (
    auth.status === 'authenticated' &&
    (auth.permissions.has(WILDCARD_PERMISSION) ||
      auth.permissions.has(getKindDescriptor(kind).writePermission))
  );
}

/**
 * Checks whether the caller may mutate an installed package in the given scope.
 * Platform-scoped plugins and all adapters require `platform-settings:write`.
 * Project-scoped plugins require `plugins:write`.
 */
export function canManageInstalledPackage(
  auth: AuthState,
  kind: PackageKind,
  scope: 'project' | 'platform',
): boolean {
  if (auth.status !== 'authenticated') {
    return false;
  }
  if (auth.permissions.has(WILDCARD_PERMISSION)) {
    return true;
  }
  const required = scope === 'platform' || kind === 'adapter'
    ? PERMISSIONS.PLATFORM_SETTINGS_WRITE
    : PERMISSIONS.PLUGINS_WRITE;
  return auth.permissions.has(required);
}

/**
 * Checks whether the caller may manage platform-scoped MCP servers or policy.
 */
export function canWritePlatformMcp(auth: AuthState): boolean {
  return (
    auth.status === 'authenticated'
    && (auth.permissions.has(WILDCARD_PERMISSION)
      || auth.permissions.has(PERMISSIONS.PLATFORM_SETTINGS_WRITE))
  );
}

/**
 * Checks whether the caller may manage project-scoped MCP servers.
 */
export function canWriteProjectMcp(auth: AuthState): boolean {
  return (
    auth.status === 'authenticated'
    && (auth.permissions.has(WILDCARD_PERMISSION)
      || auth.permissions.has(PERMISSIONS.PLUGINS_WRITE))
  );
}
