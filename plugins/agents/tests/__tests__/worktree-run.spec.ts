import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectWorkspaceDiff, materializeAgentWorkspace } from '../../src/workspace/agent-workspace.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); } });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-worktree-'));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  writeFileSync(join(root, 'file.txt'), 'original\n');
  git('add', 'file.txt');
  git('commit', '-m', 'fixture');
  return { root, git, base: git('rev-parse', 'HEAD') };
}

describe('isolated agent workspace', () => {
  // case: S-367.3
  it('uses the workspace provider and reports changes against the immutable base', async () => {
    const { root, git, base } = fixture();
    const checkout = join(root, '.worktrees', 'ws_test');
    mkdirSync(join(root, '.worktrees'));
    git('worktree', 'add', '--detach', checkout, base);
    const workspace = { materialize: vi.fn(async () => ({
      workspaceId: 'ws_test', provider: 'worktree', status: 'ready' as const,
      rootPath: checkout, createdAt: '', updatedAt: '', metadata: { baseCommit: base, repoRoot: root, runId: 'run_123' },
    })) };
    const result = await materializeAgentWorkspace(workspace, root, 'run_123', 'HEAD');
    writeFileSync(join(checkout, 'file.txt'), 'changed\n');
    writeFileSync(join(checkout, 'new.txt'), 'new content\n');
    expect(await inspectWorkspaceDiff(result)).toEqual({ baseCommit: base, changedFiles: ['file.txt', 'new.txt'], diff: expect.stringContaining('+new content') });
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');
    expect(workspace.materialize).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: realpathSync(root), ownerRunId: 'run_123', sourceRef: 'HEAD' }));
  });

  // case: S-367.3
  it('rejects a provider that returns the original checkout', async () => {
    const { root, base } = fixture();
    const workspace = { materialize: async () => ({
      workspaceId: 'ws_test', provider: 'worktree', status: 'ready' as const,
      rootPath: root, createdAt: '', updatedAt: '', metadata: { baseCommit: base, repoRoot: root, runId: 'run_123' },
    }) };
    await expect(materializeAgentWorkspace(workspace, root, 'run_123')).rejects.toThrow(/isolat/i);
  });
});

// case: S-367.4
it('rejects file URLs before provisioning and requires an actual Git worktree provider', async () => {
  const { root } = fixture();
  const client = { materialize: vi.fn(async () => ({
    workspaceId: 'other', provider: 'workspace-localfs', status: 'ready' as const, createdAt: '', updatedAt: '', rootPath: root,
  })) };
  await expect(materializeAgentWorkspace(client, root, 'run_1', 'file:///tmp/other')).rejects.toThrow(/source ref/i);
  expect(client.materialize).not.toHaveBeenCalled();
  await expect(materializeAgentWorkspace(client, root, 'run_1')).rejects.toThrow(/configure.*worktree/i);
});
