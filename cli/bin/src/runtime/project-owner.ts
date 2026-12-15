import { resolveProjectRoot } from '@kb-labs/core-workspace';
import { createProjectRegistry, resolveProjectExecutionContext } from '@kb-labs/core-project-registry';

/** Resolve the owning registered project from cwd, including supported Git worktrees. */
export async function resolveCliProjectOwnerId(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const owner = await resolveProjectRoot({ cwd, env });
  const context = await resolveProjectExecutionContext(
    createProjectRegistry({ env }),
    owner.projectId,
  );
  return context.projectId;
}
