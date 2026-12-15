import { issueAnalyticsReadScope } from '@kb-labs/core-platform';
import type { PluginContextDescriptor } from '@kb-labs/plugin-contracts';

export function resolveAnalyticsReadTypes(value: unknown): string[] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
  const types = (value as Record<string, unknown>).types;
  if (!Array.isArray(types) || !types.length ||
      !types.every(type => typeof type === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(type))) { return undefined; }
  return [...new Set(types as string[])];
}
export function resolveAnalyticsReadScope(descriptor: PluginContextDescriptor): string | undefined {
  const types = resolveAnalyticsReadTypes(descriptor.permissions.platform?.analyticsRead);
  const grant = descriptor.permissions.platform?.analyticsRead;
  const projectRead = grant && Array.isArray(grant.types) && grant.types.length === 0 &&
    (grant.projectStats === true || grant.projectEvents === true);
  return descriptor.pluginId && (types || projectRead) ? issueAnalyticsReadScope({
    pluginId: descriptor.pluginId, types: types ?? [], projectStats: grant?.projectStats === true,
    projectEvents: grant?.projectEvents === true, payload: grant?.payload === true,
  }) : undefined;
}
