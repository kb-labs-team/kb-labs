import { resolveProjectRoot } from '@kb-labs/core-workspace';
import { createProjectRegistry, resolveProjectExecutionContext } from '@kb-labs/core-project-registry';

export interface ResolvedCliProjectOwner {
  projectId: string;
  projectRoot: string;
}

/**
 * Resolve the owning registered project from an explicit command-declared
 * project ID (when provided) or from cwd, including supported Git worktrees.
 */
export async function resolveCliProjectOwner(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { explicitProjectId?: string } = {},
): Promise<ResolvedCliProjectOwner> {
  const registry = createProjectRegistry({ env });
  const targetProjectId = options.explicitProjectId?.trim()
    || (await resolveProjectRoot({ cwd, env })).projectId;
  const context = await resolveProjectExecutionContext(registry, targetProjectId);
  return {
    projectId: context.projectId,
    projectRoot: context.projectRoot,
  };
}

/** Resolve the owning registered project ID from cwd, including supported Git worktrees. */
export async function resolveCliProjectOwnerId(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const owner = await resolveCliProjectOwner(cwd, env);
  return owner.projectId;
}
