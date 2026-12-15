import { issueActivityScope, type ActivityScopeIdentity } from '@kb-labs/core-platform';
import type { PluginContextDescriptor } from '@kb-labs/plugin-contracts';

export function resolveActivityPermissions(value: unknown): Pick<ActivityScopeIdentity, 'permissions' | 'readSources'> {
  const grant = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const read = grant.read;
  const sourceGrant = read && typeof read === 'object' && !Array.isArray(read)
    ? (read as Record<string, unknown>).sources : undefined;
  const sources = Array.isArray(sourceGrant) &&
    sourceGrant.every(source => typeof source === 'string' && source.trim().length > 0)
    ? [...sourceGrant] as string[] : undefined;
  const permissions: ActivityScopeIdentity['permissions'] = [];
  if (read === true || sources !== undefined) { permissions.push('activity.read'); }
  if (grant.publish === true) { permissions.push('activity.publish'); }
  if (grant.update === true) { permissions.push('activity.update'); }
  return { permissions, ...(sources ? { readSources: sources } : {}) };
}

export function resolveActivityScope(descriptor: PluginContextDescriptor): string | undefined {
  const grant = resolveActivityPermissions(descriptor.permissions.platform?.activity);
  if (!descriptor.tenantId || !descriptor.projectId || !grant.permissions.length) { return undefined; }
  return issueActivityScope({
    tenantId: descriptor.tenantId, projectId: descriptor.projectId, pluginId: descriptor.pluginId, ...grant,
    ...(descriptor.hostContext.host === 'workflow' && descriptor.hostContext.activityId
      ? { parentId: descriptor.hostContext.activityId } : {}),
  });
}
