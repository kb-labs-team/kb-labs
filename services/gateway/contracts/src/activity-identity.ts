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
    // The forwarded contract does not distinguish a user API token from a
    // verified human session. Human-only approvals therefore fail closed.
    actorType: local || auth.type === 'machine' ? 'machine' as const : 'shared' as const,
    permissions: local ? ['*'] : auth.permissions
      .filter(permission => /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(permission))
      .map(permission => permission.replace(':', '.')) ,
  };
}

export function localActivityIdentity(projectId: string) {
  return activityIdentity({
    type: 'machine', userId: 'local-admin', namespaceId: 'local',
    tier: 'enterprise', permissions: [],
  }, projectId);
}
