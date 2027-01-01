import { PERMISSIONS, WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { AuthState } from './auth-provider';

export interface StudioAccess {
  canAdminister: boolean;
  canViewMarketplace: boolean;
  canManageMarketplaceTrust: boolean;
  canViewPlatform: boolean;
  canViewQuotas?: boolean;
  canViewMcp: boolean;
  canViewUsers: boolean;
  canViewInvites: boolean;
  canViewAudit?: boolean;
  canViewLogs?: boolean;
  canViewRoles?: boolean;
  canManageRoles?: boolean;
  canManageApiTokens?: boolean;
  canManagePersonalConnections?: boolean;
  isLocalOperator?: boolean;
  isLocal?: boolean;
  isMachine: boolean;
}

export function getStudioAccess(auth: AuthState): StudioAccess {
  const isMachine = auth.status === 'authenticated' && auth.user.namespaceId !== undefined;
  const isLocalOperator =
    auth.status === 'authenticated' &&
    auth.user.principalKind === 'local' &&
    auth.user.accessMode === 'local';
  const authenticated = auth.status === 'authenticated';
  const has = (permission: string) =>
    auth.permissions.has(WILDCARD_PERMISSION) || auth.permissions.has(permission);
  const caps = auth.status === 'authenticated' ? auth.user.capabilities : undefined;

  const canViewMarketplace =
    authenticated &&
    (has(PERMISSIONS.MARKETPLACE_READ) ||
      has(PERMISSIONS.PLUGINS_WRITE) ||
      has(PERMISSIONS.PLATFORM_SETTINGS_WRITE));
  const canManageMarketplaceTrust = authenticated && has(PERMISSIONS.MARKETPLACE_TRUST);
  const canViewPlatform = authenticated && has('platform-settings:read');
  const canViewQuotas = authenticated && (isLocalOperator || has(PERMISSIONS.QUOTAS_READ));
  const canViewMcp = canViewPlatform || (authenticated && has('plugins:write'));
  const canViewUsers = authenticated && !isMachine && has('users:read');
  const canViewInvites = authenticated && !isMachine && has('invites:read');
  const canViewAudit = authenticated && !isMachine && has(PERMISSIONS.AUDIT_READ);
  const canViewLogs = authenticated && has(PERMISSIONS.LOGS_READ);
  const canManageRoles =
    authenticated &&
    (caps?.manageRoles !== undefined
      ? caps.manageRoles
      : (!isMachine && has('iam:roles:manage')));
  const canManageApiTokens =
    authenticated &&
    (caps?.manageApiTokens !== undefined
      ? caps.manageApiTokens
      : (isLocalOperator || !isMachine));
  const canManagePersonalConnections =
    authenticated && (isLocalOperator || !isMachine);

  return {
    canAdminister:
      canViewPlatform ||
      canViewQuotas ||
      canViewMcp ||
      canViewUsers ||
      canViewInvites ||
      canViewAudit ||
      canManageRoles,
    canViewMarketplace,
    canManageMarketplaceTrust,
    canViewPlatform,
    canViewQuotas,
    canViewMcp,
    canViewUsers,
    canViewInvites,
    canViewAudit,
    canViewLogs,
    ...(canManageRoles ? { canViewRoles: true, canManageRoles: true } : {}),
    ...(canManageApiTokens ? { canManageApiTokens: true } : {}),
    ...(canManagePersonalConnections ? { canManagePersonalConnections: true } : {}),
    ...(isLocalOperator ? { isLocalOperator: true } : {}),
    isLocal: Boolean(isLocalOperator),
    isMachine,
  };
}
