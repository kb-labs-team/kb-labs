import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { createCapturedUI, createTestContext } from '@kb-labs/sdk/testing';
import pushCommand from '../../src/cli/commands/push.js';

const cleanups: Array<() => void> = [];
let root: string;
let remoteDir: string;
let repoDir: string;

async function setupRepoWithBareRemote(branch = 'feature/test'): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'kb-commit-push-cli-'));
  remoteDir = join(root, 'remote.git');
  repoDir = join(root, 'repo');

  await simpleGit(root).raw(['init', '--bare', remoteDir]);
  await simpleGit(root).clone(remoteDir, repoDir);

  const git = simpleGit(repoDir);
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await git.checkoutLocalBranch(branch);
  await writeFile(join(repoDir, 'README.md'), '# initial\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  await git.raw(['push', '-u', 'origin', branch]);
}

function makeCtx(cwd: string) {
  const { ui, captured } = createCapturedUI();
  const { ctx, cleanup } = createTestContext({ ui, cwd, host: 'cli' });
  cleanups.push(cleanup);
  return { ctx, captured };
}

beforeEach(async () => {
  await setupRepoWithBareRemote('feature/test');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env.KB_EXECUTION_HOST_TYPE;
  await rm(root, { recursive: true, force: true });
});

describe('commit:push', () => {
  it('returns success with 0 commits when branch is already up to date', async () => {
    const { ctx } = makeCtx(repoDir);
    const result = await pushCommand.execute(ctx as never, { json: true });

    expect(result).toEqual({
      success: true,
      remote: 'origin',
      branch: 'feature/test',
      commits: 0,
    });
  });

  it('pushes local commits to a real bare git remote', async () => {
    const git = simpleGit(repoDir);
    await writeFile(join(repoDir, 'feature.ts'), 'export const feature = 1;\n');
    await git.add('feature.ts');
    await git.commit('feat: add feature');

    const { ctx, captured } = makeCtx(repoDir);
    const result = await pushCommand.execute(ctx as never, {});

    expect(result).toEqual({
      success: true,
      remote: 'origin',
      branch: 'feature/test',
      commits: 1,
    });
    expect(captured.success.length).toBeGreaterThan(0);

    const remoteLog = await simpleGit(remoteDir).raw(['log', '-1', '--format=%s', 'feature/test']);
    expect(remoteLog.trim()).toBe('feat: add feature');
  });

  it('refuses --force push to a protected branch', async () => {
    const git = simpleGit(repoDir);
    await git.checkoutLocalBranch('main');
    await writeFile(join(repoDir, 'main.txt'), 'change\n');
    await git.add('main.txt');
    await git.commit('chore: main change');

    const { ctx } = makeCtx(repoDir);
    const result = await pushCommand.execute(ctx as never, { force: true });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Commit push failed' },
    });
  });

  it('fails closed in cloud execution host mode without a vault push delegate', async () => {
    process.env.KB_EXECUTION_HOST_TYPE = 'cloud';
    const git = simpleGit(repoDir);
    await writeFile(join(repoDir, 'cloud.ts'), 'export const cloud = true;\n');
    await git.add('cloud.ts');
    await git.commit('feat: cloud commit');

    const { ctx } = makeCtx(repoDir);
    const result = await pushCommand.execute(ctx as never, {});

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Commit push failed' },
    });
    const remoteLog = await simpleGit(remoteDir).raw(['log', '-1', '--format=%s', 'feature/test']);
    expect(remoteLog.trim()).toBe('chore: initial commit');
  });
});
