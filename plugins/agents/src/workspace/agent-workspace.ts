import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceInfo, WorkspaceMaterializeRequest } from '@kb-labs/plugin-contracts';

const exec = promisify(execFile);
type WorkspaceClient = { materialize(request: WorkspaceMaterializeRequest): Promise<WorkspaceInfo> };
export interface AgentWorkspace {
  workspaceId: string;
  rootPath: string;
  baseCommit: string;
  projectRoot: string;
  ownerRunId: string;
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await exec('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return result.stdout;
}

async function commonGitDir(root: string): Promise<string> {
  const path = (await git(root, ['rev-parse', '--git-common-dir'])).trim();
  return realpath(resolve(root, path));
}

export async function materializeAgentWorkspace(
  client: WorkspaceClient, projectRoot: string, ownerRunId: string, sourceRef = 'HEAD',
): Promise<AgentWorkspace> {
  // Filesystem providers can interpret a source ref as a directory to create.
  if (typeof sourceRef !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(sourceRef) || sourceRef.includes('..')) {
    throw new Error('Invalid workspace source ref. Use a Git branch, tag or commit.');
  }
  const original = await realpath(projectRoot);
  const workspace = await client.materialize({ projectRoot: original, ownerRunId, sourceRef });
  if (workspace.provider !== 'worktree') {
    throw new Error('Isolated checkout unavailable. Configure the Git worktree workspace provider or choose Current branch.');
  }
  const baseCommit = workspace.metadata?.baseCommit;
  const rootPath = workspace.rootPath && await realpath(workspace.rootPath);
  if (workspace.status !== 'ready' || !rootPath ||
      rootPath === original || workspace.metadata?.runId !== ownerRunId ||
      typeof baseCommit !== 'string' || !/^[a-f0-9]{40,64}$/i.test(baseCommit) ||
      await commonGitDir(rootPath) !== await commonGitDir(original)) {
    throw new Error('Workspace provider did not return an isolated worktree owned by this run');
  }
  const top = await realpath((await git(rootPath, ['rev-parse', '--show-toplevel'])).trim());
  if (top !== rootPath) { throw new Error('Workspace root is not the isolated checkout root'); }
  await git(rootPath, ['cat-file', '-e', baseCommit + '^{commit}']);
  return { workspaceId: workspace.workspaceId, rootPath, baseCommit, projectRoot: original, ownerRunId };
}

export async function inspectWorkspaceDiff(workspace: AgentWorkspace) {
  if (!/^[a-f0-9]{40,64}$/i.test(workspace.baseCommit) ||
      await commonGitDir(workspace.rootPath) !== await commonGitDir(workspace.projectRoot)) {
    throw new Error('Workspace ownership or base commit could not be verified');
  }
  const paths = await git(workspace.rootPath, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', workspace.baseCommit, '--']);
  const untracked = await git(workspace.rootPath, ['ls-files', '--others', '--exclude-standard', '-z']);
  let diff = await git(workspace.rootPath, ['diff', '--no-ext-diff', '--no-textconv', '--binary', workspace.baseCommit, '--']);
  for (const file of untracked.split('\0').filter(Boolean)) {
    try {
      diff += await git(workspace.rootPath, ['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-index', '--', '/dev/null', file]);
    } catch (error) {
      const result = error as { code?: number; stdout?: string };
      if (result.code !== 1 || typeof result.stdout !== 'string') { throw error; }
      diff += result.stdout;
    }
  }
  return { baseCommit: workspace.baseCommit, changedFiles: [...new Set((paths + untracked).split('\0').filter(Boolean))], diff };
}

function recordPath(projectRoot: string, runId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(runId)) { throw new Error('Invalid run ID'); }
  return join(resolve(projectRoot), '.kb', 'agents', 'workspaces', runId + '.json');
}

/** Each run can inspect the diff, but the worktree retains its original Git owner. */
export async function rememberAgentWorkspace(workspace: AgentWorkspace, sessionId: string, runId: string): Promise<void> {
  const dir = join(workspace.projectRoot, '.kb', 'agents', 'workspaces');
  await mkdir(dir, { recursive: true });
  const file = recordPath(workspace.projectRoot, runId);
  await writeFile(file + '.tmp', JSON.stringify({ ...workspace, runId, sessionId }), { mode: 0o600 });
  await rename(file + '.tmp', file);
}

export async function getAgentWorkspace(runId: string, projectRoot: string, sessionId?: string): Promise<AgentWorkspace | undefined> {
  try {
    const original = await realpath(projectRoot);
    const workspace = JSON.parse(await readFile(recordPath(original, runId), 'utf8')) as AgentWorkspace & { runId?: string; sessionId?: string };
    if ((workspace.runId ?? workspace.ownerRunId) !== runId ||
        (sessionId && (workspace.sessionId !== sessionId || workspace.ownerRunId !== runId)) ||
        await realpath(workspace.projectRoot) !== original || workspace.rootPath === original ||
        await realpath(workspace.rootPath) !== workspace.rootPath ||
        await realpath((await git(workspace.rootPath, ['rev-parse', '--show-toplevel'])).trim()) !== workspace.rootPath ||
        await commonGitDir(workspace.rootPath) !== await commonGitDir(original)) { return undefined; }
    const gitDir = await realpath((await git(workspace.rootPath, ['rev-parse', '--absolute-git-dir'])).trim());
    const owner = (await readFile(join(gitDir, 'kb-workflow-owner-run'), 'utf8')).trim();
    const base = (await readFile(join(gitDir, 'kb-workflow-base'), 'utf8')).trim();
    if (owner !== workspace.ownerRunId || base !== workspace.baseCommit || !/^[a-f0-9]{40,64}$/i.test(base)) { return undefined; }
    await git(workspace.rootPath, ['cat-file', '-e', base + '^{commit}']);
    return workspace;
  } catch { return undefined; }
}
