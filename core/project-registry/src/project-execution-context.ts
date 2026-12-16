import type { ProjectExecutionContext, ProjectId } from '@kb-labs/core-contracts';
import type { IProjectRegistry } from './interface.js';
import { ProjectRegistryError } from './errors.js';
import { isProjectId } from './project-id.js';

type ProjectExecutionRegistry = Pick<IProjectRegistry, 'getById'>;

function unknownProject(projectId: string, reason: string): ProjectRegistryError {
  return new ProjectRegistryError(
    { code: 'KB_PROJECT_UNKNOWN', details: { path: projectId } },
    `Project "${projectId}" cannot be used for execution: ${reason}.`,
  );
}

/**
 * Resolve an exact, active, available registry identity for project execution.
 * Management lookups by name or path must continue to use `get()`/`showProject()`.
 */
export async function resolveProjectExecutionContext(
  registry: ProjectExecutionRegistry,
  projectId: ProjectId,
): Promise<ProjectExecutionContext & { registrationId?: string }> {
  if (!isProjectId(projectId)) {
    throw unknownProject(projectId, 'the reference is not a project ID');
  }

  const view = await registry.getById(projectId);
  if (view.project.status !== 'active') {
    throw unknownProject(projectId, `the project is ${view.project.status}`);
  }
  if (!view.pathExists) {
    throw unknownProject(projectId, 'the registered folder is missing');
  }

  return {
    projectId: view.project.id, projectRoot: view.project.path,
    ...(view.project.registrationId !== undefined ? { registrationId: view.project.registrationId } : {}),
  };
}
