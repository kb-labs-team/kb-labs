import type { AuthState } from './auth-provider';

export function getStudioAccess(auth: AuthState) {
  const isMachine = auth.status === 'authenticated' && auth.user.namespaceId !== undefined;
  const authenticated = auth.status === 'authenticated';
  const canViewPlatform = authenticated && auth.permissions.has('platform-settings:read');
  const canViewUsers = authenticated && !isMachine && auth.permissions.has('users:read');
  const canViewInvites = authenticated && !isMachine && auth.permissions.has('invites:read');

  return {
    canAdminister: canViewPlatform || canViewUsers || canViewInvites,
    canViewPlatform,
    canViewUsers,
    canViewInvites,
    isMachine,
  };
}
