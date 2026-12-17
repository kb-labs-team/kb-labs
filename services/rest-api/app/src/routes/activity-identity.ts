import { activityIdentity, localActivityIdentity, readForwardedIdentity } from '@kb-labs/gateway-contracts';

/** Resolve Activity authority using the same verified boundary for commands and routes. */
export function resolveActivityIdentity(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  projectId: string | undefined,
  localMode: boolean,
  secret: string | undefined,
): { projectId: string; tenantId: string; permissions: readonly string[]; canApprove?: boolean } | undefined {
  if (!projectId) { return undefined; }
  const forwarded = readForwardedIdentity(headers, secret);
  const identity = forwarded.kind === 'identity'
    ? activityIdentity(forwarded.auth, projectId)
    : localMode ? localActivityIdentity(projectId) : undefined;
  if (!identity) { return undefined; }
  return {
    projectId, tenantId: identity.tenantId,
    ...((identity.actorType === 'human' || identity.localOperator) &&
      (identity.permissions.includes('*') || identity.permissions.includes('activity.answer'))
      ? { canApprove: true } : {}),
    permissions: identity.permissions.map(permission => permission === '*' ? '*' : permission.replace('.', ':')),
  };
}

export function isLocalActivityMode(config: unknown): boolean {
  return !!config && typeof config === 'object' && 'access' in config &&
    !!config.access && typeof config.access === 'object' && 'mode' in config.access && config.access.mode === 'local';
}
