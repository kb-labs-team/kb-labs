import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { AuthState } from './auth-provider';

export interface StudioAccess {
  canAdminister: boolean;
  canViewPlatform: boolean;
  canViewUsers: boolean;
  canViewInvites: boolean;
  canViewRoles?: boolean;
  isMachine: boolean;
}

export function getStudioAccess(auth: AuthState): StudioAccess {
  const isMachine = auth.status === 'authenticated' && auth.user.namespaceId !== undefined;
  const authenticated = auth.status === 'authenticated';
  const has = (permission: string) =>
    auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has(permission);

  const canViewPlatform = authenticated && has('platform-settings:read');
  const canViewUsers = authenticated && !isMachine && has('users:read');
  const canViewInvites = authenticated && !isMachine && has('invites:read');
  const canViewRoles = authenticated && !isMachine && has('iam:roles:manage');

  return {
    canAdminister: canViewPlatform || canViewUsers || canViewInvites || canViewRoles,
    canViewPlatform,
    canViewUsers,
    canViewInvites,
    ...(canViewRoles ? { canViewRoles: true } : {}),
    isMachine,
  };
}
