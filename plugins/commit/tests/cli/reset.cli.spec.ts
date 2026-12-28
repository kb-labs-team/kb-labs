import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { createCapturedUI, createTestContext } from '@kb-labs/sdk/testing';
import { hasPlan, savePlan } from '../../src/core/index.js';
import type { CommitPlan } from '../../src/contracts/index.js';
import resetCommand from '../../src/cli/commands/reset.js';

interface ResetInput {
  scope?: string;
}

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-reset-cli-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await writeFile(join(dir, 'README.md'), '# fixture\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  return dir;
}

function makePlan(repoRoot: string): CommitPlan {
  return {
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    repoRoot,
    gitStatus: { staged: [], unstaged: [], untracked: ['a.ts'] },
    commits: [
      { id: 'c1', type: 'feat', message: 'add file', files: ['a.ts'], releaseHint: 'minor', breaking: false },
    ],
    metadata: { totalFiles: 1, totalCommits: 1, llmUsed: false, tokensUsed: 0, escalated: false },
  };
}

function makeCtx(cwd: string) {
  const { ui, captured } = createCapturedUI();
  const { ctx, cleanup } = createTestContext({ ui, cwd, host: 'cli' });
  cleanups.push(cleanup);
  return { ctx, captured };
}

beforeEach(async () => {
  repo = await initTempRepo();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(repo, { recursive: true, force: true });
});

describe('commit:reset', () => {
  it('RESET-01: clears existing plan on disk and prints success', async () => {
    await savePlan(repo, makePlan(repo), 'root');
    expect(await hasPlan(repo, 'root')).toBe(true);

    const { ctx, captured } = makeCtx(repo);
    const result = await resetCommand.execute(ctx as never, {} as ResetInput);

    expect(result).toMatchObject({ success: true, message: 'Commit plan cleared successfully.' });
    expect(await hasPlan(repo, 'root')).toBe(false);
    expect(captured.success.length).toBeGreaterThan(0);
  });

  it('RESET-02: no plan exits 0 with info message', async () => {
    const { ctx, captured } = makeCtx(repo);
    const result = await resetCommand.execute(ctx as never, {} as ResetInput);

    expect(result).toMatchObject({ success: true, message: 'No commit plan to clear.' });
    expect(captured.infos.length).toBeGreaterThan(0);
  });

  it('RESET-03: --dry-run shows intent without clearing plan', async () => {
    await savePlan(repo, makePlan(repo), 'root');
    const { ctx, captured } = makeCtx(repo);

    const result = await resetCommand.execute(ctx as never, {
      flags: { 'dry-run': true, scope: 'root' },
      argv: [],
    } as never);

    expect(result).toMatchObject({ summary: expect.stringContaining('Clear commit plan'), operations: expect.any(Array) });
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(await hasPlan(repo, 'root')).toBe(true);
  });

  it('RESET-04: clears only the requested scope plan', async () => {
    await savePlan(repo, makePlan(repo), 'root');
    await savePlan(repo, makePlan(repo), 'backend');

    const { ctx } = makeCtx(repo);
    await resetCommand.execute(ctx as never, { scope: 'backend' } as ResetInput);

    expect(await hasPlan(repo, 'backend')).toBe(false);
    expect(await hasPlan(repo, 'root')).toBe(true);
  });
});
