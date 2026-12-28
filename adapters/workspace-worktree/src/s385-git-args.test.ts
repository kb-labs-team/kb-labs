import { describe, expect, it, vi, beforeEach } from 'vitest';
import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { WorktreeWorkspaceAdapter } from './index.js';
import { exportGitPatch } from './export-patch.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    symlinkSync: vi.fn(),
    rmSync: vi.fn(),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, realpath: vi.fn(async (file: string) => file), writeFile: vi.fn(async () => {}) };
});

vi.mock('node:child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: unknown, cb: (err: Error) => void) =>
    cb(new Error('exec() must never be called'))
  ),
  execFile: vi.fn(
    (
      _file: string,
      args: string[],
      _opts: unknown,
      cb: (err: null, res: { stdout: string; stderr: string }) => void,
    ) => {
      const stdout =
        (args[0] === 'rev-parse' && args.includes('--verify')) ||
        args.join(' ') === 'rev-parse HEAD'
          ? 'a'.repeat(40)
          : args.join(' ') === 'rev-parse --git-dir'
            ? '.git'
            : '';
      cb(null, { stdout, stderr: '' });
    },
  ),
  spawn: vi.fn(),
}));

describe('S-385.2 WorktreeWorkspaceAdapter git argument safety', () => {
  beforeEach(() => {
    vi.mocked(exec).mockClear();
    vi.mocked(execFile).mockClear();
    vi.mocked(existsSync).mockReturnValue(false);
  });

  // case: S-385.2
  it('invokes git via execFile argument arrays and never calls shell exec()', async () => {
    const adapter = new WorktreeWorkspaceAdapter({
      workspace: { projectRoot: '/repo', platformRoot: '/platform' },
      initSubmodules: true,
      installDeps: true,
      toolDistPaths: [],
    });

    await adapter.materialize({ workspaceId: 'wt_safe', sourceRef: 'main' });

    expect(exec).not.toHaveBeenCalled();
    const calls = vi.mocked(execFile).mock.calls.map(([file, args]) => ({ file, args }));
    expect(calls).toContainEqual({
      file: 'git',
      args: ['worktree', 'add', '--detach', '/repo/.worktrees/wt_safe', 'a'.repeat(40)],
    });
    expect(calls).toContainEqual({
      file: 'git',
      args: ['submodule', 'update', '--recursive'],
    });
    expect(calls).toContainEqual({
      file: 'pnpm',
      args: ['install', '--frozen-lockfile', '--ignore-scripts'],
    });

    await adapter.release('wt_safe');
    await adapter.destroy('wt_safe');
    expect(exec).not.toHaveBeenCalled();
    expect(vi.mocked(execFile).mock.calls.map(([file, args]) => ({ file, args }))).toContainEqual({
      file: 'git',
      args: ['worktree', 'remove', '--force', '/repo/.worktrees/wt_safe'],
    });
  });

  // case: S-385.2
  it('rejects option-like refs, whitespace, null bytes, and shell metacharacters', async () => {
    const adapter = new WorktreeWorkspaceAdapter({
      workspace: { projectRoot: '/repo', platformRoot: '/platform' },
      initSubmodules: false,
      installDeps: false,
      toolDistPaths: [],
    });

    for (const ref of [
      '--upload-pack=evil',
      '-c',
      'main;id',
      'main$(id)',
      'main`id`',
      'main\0ref',
      'main ref',
      'main..other',
    ]) {
      await expect(adapter.materialize({ sourceRef: ref })).rejects.toThrow('Invalid branch name');
    }

    await expect(adapter.resolveSourceRef('--output=/tmp/pwn', '/repo')).rejects.toThrow(
      'Invalid git ref',
    );
    await expect(adapter.resolveSourceRef('HEAD\0', '/repo')).rejects.toThrow('Invalid git ref');
    await expect(adapter.resolveSourceRef('HEAD main', '/repo')).rejects.toThrow('Invalid git ref');
    await expect(exportGitPatch('/repo', '--output=/tmp/pwn')).rejects.toThrow(
      'Invalid base commit hash',
    );
    expect(exec).not.toHaveBeenCalled();
  });
});
