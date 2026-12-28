import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectRegistry } from '@kb-labs/core-project-registry';
import { resolveCliProjectOwner, resolveCliProjectOwnerId } from '../project-owner.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe('CLI project owner resolution', () => {
  // case: S-198.5
  it('resolves an external Git worktree to its registered project owner', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-cli-worktree-owner-'));
    temporaryDirectories.push(root);
    const projectRoot = path.join(root, 'project');
    const worktreeRoot = path.join(root, 'agent-worktree');
    const home = path.join(root, 'home');
    await mkdir(projectRoot);
    await mkdir(home);
    await writeFile(path.join(projectRoot, 'README.md'), 'project fixture\n');
    const git = (args: string[]) => execFileSync('git', args, { cwd: projectRoot, stdio: 'pipe' });
    git(['init']);
    git(['config', 'user.email', 'fixture@example.test']);
    git(['config', 'user.name', 'Fixture']);
    git(['add', 'README.md']);
    git(['commit', '-m', 'fixture']);
    git(['worktree', 'add', worktreeRoot, 'HEAD']);

    const env = {
      ...process.env,
      KB_HOME: home,
      KB_PROJECT_ID: 'prj_untrusted_override',
    };
    const registry = createProjectRegistry({ env });
    const registered = await registry.add(projectRoot);

    await expect(resolveCliProjectOwnerId(worktreeRoot, env)).resolves.toBe(registered.project.id);
  });

  // case: S-433.4
  it('resolves an explicitly requested project ID when cwd is outside any registered project', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-cli-explicit-owner-'));
    temporaryDirectories.push(root);
    const projectRoot = path.join(root, 'project');
    const home = path.join(root, 'home');
    await mkdir(projectRoot);
    await mkdir(home);
    const env = { ...process.env, KB_HOME: home };
    const registry = createProjectRegistry({ env });
    const registered = await registry.add(projectRoot);

    await expect(
      resolveCliProjectOwner('/', env, { explicitProjectId: registered.project.id }),
    ).resolves.toEqual({
      projectId: registered.project.id,
      projectRoot: registered.project.path,
    });
    await expect(resolveCliProjectOwnerId('/', env)).rejects.toThrow();
  });
});
