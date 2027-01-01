import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../src/core/planning/session-manager.js';
import { rememberAgentWorkspace } from '../../src/workspace/agent-workspace.js';
import { RunManager } from '../../src/rest/run-manager.js';
import { applyWorktreeHandler, discardWorktreeHandler } from '../../src/rest/handlers/worktree-lifecycle-handler.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function initRepo(repoDir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'file.txt'), 'line 1\n', 'utf8');
  execFileSync('git', ['add', 'file.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function createOwnedWorktree(repoDir: string, worktreeDir: string, ownerRunId: string, baseCommit: string): void {
  execFileSync('git', ['worktree', 'add', '--detach', worktreeDir, baseCommit], { cwd: repoDir });
  const gitDir = execFileSync('git', ['-C', worktreeDir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  writeFileSync(join(gitDir, 'kb-workflow-owner-run'), ownerRunId, 'utf8');
  writeFileSync(join(gitDir, 'kb-workflow-base'), baseCommit, 'utf8');
}

function makeCtx(cwd: string, db: InMemoryDocumentDatabase, permissions: string[] = ['plugins:write'], secured = false): PluginContextV3 {
  const permSet = new Set(permissions);
  return {
    host: 'rest',
    cwd,
    tenantId: 't1',
    projectId: 'p1',
    hostContext: { securedMode: secured, canApprove: true },
    caller: {
      authenticated: true,
      userId: 'u1',
      hasPermission: (p: string) => permSet.has(p),
      requirePermission: (p: string) => {
        if (!permSet.has(p)) {
          throw new Error(`Missing ${p}`);
        }
      },
    },
    platform: {
      logger: mockLogger(),
      documentDatabase: db,
    },
  } as unknown as PluginContextV3;
}

let db: InMemoryDocumentDatabase;

beforeEach(() => {
  db = new InMemoryDocumentDatabase();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('applyWorktreeHandler', () => {
  it('enforces run and fs-write capabilities in secured mode', async () => {
    const repo = makeTempDir('kb-wt-cap-');
    const ctx = makeCtx(repo, db, ['plugin:@kb-labs/agents:run'], true);
    await expect(
      applyWorktreeHandler.execute(ctx, { params: { sessionId: 's1' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN' });
  });

  it('rejects sessions without an isolated worktree', async () => {
    const repo = makeTempDir('kb-wt-none-');
    const ctx = makeCtx(repo, db);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'execute', task: 'no wt', agentId: 'orchestrator' });
    await expect(
      applyWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });

  it('applies clean worktree diff onto target checkout and detects conflicts with 409', async () => {
    const repo = makeTempDir('kb-wt-repo-');
    const wt = join(makeTempDir('kb-wt-parent-'), 'wt');
    const baseCommit = initRepo(repo);
    const runId = 'run-wt-1';
    createOwnedWorktree(repo, wt, runId, baseCommit);

    const ctx = makeCtx(repo, db);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({
      mode: 'execute',
      task: 'wt task',
      agentId: 'orchestrator',
      workspaceOwnerRunId: runId,
    });
    await rememberAgentWorkspace(
      { workspaceId: 'ws-1', rootPath: wt, baseCommit, projectRoot: repo, ownerRunId: runId },
      session.id,
      runId,
    );

    const emptyRes = await applyWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput);
    expect(emptyRes).toEqual({ applied: true, changedFiles: [] });

    writeFileSync(join(wt, 'file.txt'), 'line 1\nline 2 from wt\n', 'utf8');
    const applied = await applyWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput);
    expect(applied).toEqual({ applied: true, changedFiles: ['file.txt'] });
    expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('line 1\nline 2 from wt\n');

    // Now simulate conflicting edit on target checkout.
    writeFileSync(join(repo, 'file.txt'), 'conflicting line\n', 'utf8');
    await expect(
      applyWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_CONFLICT' });
  });

  it('returns 409 when a run is reserved on the session', async () => {
    const repo = makeTempDir('kb-wt-busy-');
    const ctx = makeCtx(repo, db);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({
      mode: 'execute',
      task: 'wt busy',
      agentId: 'orchestrator',
      workspaceOwnerRunId: 'run-busy',
    });

    expect(RunManager.reserveSession(repo, session.id)).toBe(true);
    try {
      await expect(
        applyWorktreeHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput),
      ).rejects.toMatchObject({ code: 'KB_RUNTIME_CONFLICT' });
    } finally {
      RunManager.releaseSession(repo, session.id);
    }
  });
});

describe('discardWorktreeHandler', () => {
  it('returns discarded: false when session has no worktree and removes worktree when present', async () => {
    const repo = makeTempDir('kb-wt-discard-');
    const wt = join(makeTempDir('kb-wt-discard-parent-'), 'wt');
    const baseCommit = initRepo(repo);

    const ctx = makeCtx(repo, db);
    const manager = createProjectSessionManager(ctx);
    const plain = await manager.createSession({ mode: 'execute', task: 'plain', agentId: 'orchestrator' });

    expect(await discardWorktreeHandler.execute(ctx, { params: { sessionId: plain.id } } as RestInput)).toEqual({
      discarded: false,
      sessionId: plain.id,
    });

    const runId = 'run-wt-disc';
    createOwnedWorktree(repo, wt, runId, baseCommit);
    const isolated = await manager.createSession({
      mode: 'execute',
      task: 'isolated',
      agentId: 'orchestrator',
      workspaceOwnerRunId: runId,
    });
    await rememberAgentWorkspace(
      { workspaceId: 'ws-disc', rootPath: wt, baseCommit, projectRoot: repo, ownerRunId: runId },
      isolated.id,
      runId,
    );

    expect(existsSync(wt)).toBe(true);
    expect(await discardWorktreeHandler.execute(ctx, { params: { sessionId: isolated.id } } as RestInput)).toEqual({
      discarded: true,
      sessionId: isolated.id,
    });
    expect(existsSync(wt)).toBe(false);
  });

  it('returns not found for missing session', async () => {
    const repo = makeTempDir('kb-wt-missing-');
    const ctx = makeCtx(repo, db);
    await expect(
      discardWorktreeHandler.execute(ctx, { params: { sessionId: 'no-such-session' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' });
  });
});
