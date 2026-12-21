import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceInfo, WorkspaceMaterializeRequest } from '@kb-labs/sdk';

const exec = promisify(execFile);

async function git(root: string, args: string[]): Promise<string> {
  const result = await exec('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return result.stdout.trim();
}

export function createTestWorktreeProvider(defaultProjectRoot: string) {
  return {
    async materialize(request: WorkspaceMaterializeRequest): Promise<WorkspaceInfo> {
      const projectRoot = await realpath(request.projectRoot ?? defaultProjectRoot);
      const ownerRunId = request.ownerRunId ?? randomUUID();
      const sourceRef = request.sourceRef ?? 'HEAD';
      const workspaceId = request.workspaceId ?? `ws-${randomUUID().slice(0, 8)}`;
      const baseCommit = await git(projectRoot, ['rev-parse', `${sourceRef}^{commit}`]);
      const worktreeBase = join(projectRoot, '.worktrees');
      await mkdir(worktreeBase, { recursive: true });
      const rootPath = join(worktreeBase, workspaceId);
      await git(projectRoot, ['worktree', 'add', '--detach', rootPath, baseCommit]);
      const resolvedRoot = await realpath(rootPath);
      const gitDir = await realpath(await git(resolvedRoot, ['rev-parse', '--absolute-git-dir']));
      await writeFile(join(gitDir, 'kb-workflow-owner-run'), `${ownerRunId}\n`, 'utf8');
      await writeFile(join(gitDir, 'kb-workflow-base'), `${baseCommit}\n`, 'utf8');
      const now = new Date().toISOString();
      return {
        workspaceId,
        provider: 'worktree',
        status: 'ready',
        rootPath: resolvedRoot,
        createdAt: now,
        updatedAt: now,
        metadata: { runId: ownerRunId, baseCommit },
      };
    },
  };
}
