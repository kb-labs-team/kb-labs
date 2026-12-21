import { activityIdentity, localActivityIdentity, readForwardedIdentity } from '@kb-labs/gateway-contracts';

/** Resolve Activity authority using the same verified boundary for commands and routes. */
export function resolveActivityIdentity(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  projectId: string | undefined,
  localMode: boolean,
  secret: string | undefined,
): {
  projectId: string;
  tenantId: string;
  userId?: string;
  mode: 'local' | 'secured';
  securedMode: boolean;
  permissions: readonly string[];
  canApprove?: boolean;
} | undefined {
  const forwarded = readForwardedIdentity(headers, secret);
  if (forwarded.kind === 'identity') {
    const effectiveProjectId = projectId ?? forwarded.auth.projectId ?? '_platform';
    const identity = activityIdentity(forwarded.auth, effectiveProjectId);
    const securedMode = !localMode;
    return {
      projectId: effectiveProjectId,
      tenantId: identity.tenantId,
      userId: forwarded.auth.userId,
      mode: localMode ? 'local' : 'secured',
      securedMode,
      ...((identity.actorType === 'human' || identity.localOperator) &&
        (identity.permissions.includes('*') || identity.permissions.includes('activity.answer'))
        ? { canApprove: true } : {}),
      permissions: identity.permissions.map(permission => permission === '*' ? '*' : permission.replace('.', ':')),
    };
  }
  if (!localMode) { return undefined; }
  const effectiveProjectId = projectId ?? '_platform';
  const identity = localActivityIdentity(effectiveProjectId);
  return {
    projectId: effectiveProjectId,
    tenantId: identity.tenantId,
    userId: 'local-admin',
    mode: 'local',
    securedMode: false,
    canApprove: true,
    permissions: identity.permissions.map(permission => permission === '*' ? '*' : permission.replace('.', ':')),
  };
}

export function isLocalActivityMode(config: unknown): boolean {
  return !!config && typeof config === 'object' && 'access' in config &&
    !!config.access && typeof config.access === 'object' && 'mode' in config.access && config.access.mode === 'local';
}
