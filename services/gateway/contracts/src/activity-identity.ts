import type { AuthContext } from './auth.js';

/** Convert a Gateway-verified principal to the Activity authorization boundary. */
export function activityIdentity(auth: AuthContext, projectId: string) {
  // The Gateway creates this principal only in its explicitly local mode.
  const local = auth.type === 'machine' && auth.userId === 'local-admin'
    && auth.namespaceId === 'local' && !auth.tokenId;
  return {
    tenantId: auth.namespaceId,
    projectId,
    actorId: auth.userId,
    ...(local && auth.source === 'local-studio' ? { localOperator: true as const } : {}),
    actorType: local || auth.type === 'machine' ? 'machine' as const
      : auth.type === 'user' && auth.source === 'browser-session' ? 'human' as const : 'shared' as const,
    permissions: local ? ['*'] : auth.permissions
      .filter(permission => permission === '*' || /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(permission))
      .map(permission => (permission === '*' ? '*' : permission.replace(':', '.'))),
  };
}

export function localActivityIdentity(projectId: string) {
  return activityIdentity({
    type: 'machine', userId: 'local-admin', namespaceId: 'local',
    tier: 'enterprise', permissions: [],
  }, projectId);
}
