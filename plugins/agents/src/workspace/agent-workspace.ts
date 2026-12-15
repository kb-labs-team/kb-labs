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
  const original = await realpath(projectRoot);
  const workspace = await client.materialize({ projectRoot: original, ownerRunId, sourceRef });
  const baseCommit = workspace.metadata?.baseCommit;
  const rootPath = workspace.rootPath && await realpath(workspace.rootPath);
  if (workspace.provider !== 'worktree' || workspace.status !== 'ready' || !rootPath ||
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

export async function rememberAgentWorkspace(workspace: AgentWorkspace): Promise<void> {
  const dir = join(workspace.projectRoot, '.kb', 'agents', 'workspaces');
  await mkdir(dir, { recursive: true });
  const file = recordPath(workspace.projectRoot, workspace.ownerRunId);
  await writeFile(file + '.tmp', JSON.stringify(workspace), { mode: 0o600 });
  await rename(file + '.tmp', file);
}

export async function getAgentWorkspace(runId: string, projectRoot: string): Promise<AgentWorkspace | undefined> {
  try {
    const original = await realpath(projectRoot);
    const workspace = JSON.parse(await readFile(recordPath(original, runId), 'utf8')) as AgentWorkspace;
    if (workspace.ownerRunId !== runId || await realpath(workspace.projectRoot) !== original ||
        await commonGitDir(workspace.rootPath) !== await commonGitDir(original)) { return undefined; }
    const gitDir = await realpath((await git(workspace.rootPath, ['rev-parse', '--absolute-git-dir'])).trim());
    const owner = (await readFile(join(gitDir, 'kb-workflow-owner-run'), 'utf8')).trim();
    const base = (await readFile(join(gitDir, 'kb-workflow-base'), 'utf8')).trim();
    return owner === runId && base === workspace.baseCommit ? workspace : undefined;
  } catch { return undefined; }
}
