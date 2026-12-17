import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';

/**
 * Resolve a plugin REST path inside the active Studio project runtime.
 * Platform endpoints such as `/v1/projects` remain global.
 */
export function resolvePluginApiPath(endpoint: string, projectId?: string | null): string {
  if (!projectId || (!endpoint.startsWith('/v1/plugins/') && !endpoint.startsWith('/v1/activity/'))) {
    return endpoint;
  }

  const projectPath = projectServicePath(projectId, 'rest', endpoint.slice('/v1/'.length));
  return projectPath.slice('/api'.length);
}
