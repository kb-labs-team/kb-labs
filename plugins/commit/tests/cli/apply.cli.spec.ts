import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { createCapturedUI, createTestContext } from '@kb-labs/sdk/testing';
import { hasPlan, listHistory, savePlan } from '../../src/core/index.js';
import type { CommitPlan } from '../../src/contracts/index.js';
import applyCommand from '../../src/cli/commands/apply.js';

interface ApplyInput {
  force?: boolean;
  json?: boolean;
  scope?: string;
}

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-apply-cli-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await writeFile(join(dir, 'README.md'), '# fixture\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  return dir;
}

function makePlan(repoRoot: string, files: string[]): CommitPlan {
  return {
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    repoRoot,
    gitStatus: {
      staged: [],
      unstaged: [],
      untracked: files,
    },
    commits: files.map((file, idx) => ({
      id: `c${idx + 1}`,
      type: idx === 0 ? 'feat' : 'fix',
      message: idx === 0 ? 'add feature file' : 'fix bug file',
      files: [file],
      releaseHint: idx === 0 ? 'minor' : 'patch',
      breaking: false,
    })),
    metadata: {
      totalFiles: files.length,
      totalCommits: files.length,
      llmUsed: false,
      tokensUsed: 0,
      escalated: false,
    },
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

describe('commit:apply', () => {
  it('APPLY-01: applies plan against real git repo, saves history, and clears plan', async () => {
    await writeFile(join(repo, 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(repo, 'b.ts'), 'export const b = 2;\n');
    await savePlan(repo, makePlan(repo, ['a.ts', 'b.ts']), 'root');

    const { ctx, captured } = makeCtx(repo);
    const result = await applyCommand.execute(ctx as never, { force: false, json: false, scope: 'root' } as ApplyInput);

    expect(result).toMatchObject({ success: true });
    expect(captured.success.length).toBeGreaterThan(0);
    expect(await hasPlan(repo, 'root')).toBe(false);
    expect((await listHistory(repo, 'root')).length).toBeGreaterThanOrEqual(1);

    const log = await simpleGit(repo).log();
    expect(log.all.some((entry) => entry.message.includes('feat: add feature file'))).toBe(true);
    expect(log.all.some((entry) => entry.message.includes('fix: fix bug file'))).toBe(true);
  });

  it('APPLY-02: --json outputs structured result with real commit SHAs', async () => {
    await writeFile(join(repo, 'a.ts'), 'export const a = 1;\n');
    await savePlan(repo, makePlan(repo, ['a.ts']), 'root');

    const { ctx } = makeCtx(repo);
    const result = await applyCommand.execute(ctx as never, { force: false, json: true, scope: 'root' } as ApplyInput);

    expect(result).toMatchObject({
      success: true,
      commits: [expect.objectContaining({ id: 'c1', sha: expect.stringMatching(/^[0-9a-f]{7,}$/) })],
      errors: [],
    });
  });

  it('APPLY-03: --dry-run shows intent without applying or clearing plan', async () => {
    await writeFile(join(repo, 'a.ts'), 'export const a = 1;\n');
    await savePlan(repo, makePlan(repo, ['a.ts']), 'root');

    const { ctx, captured } = makeCtx(repo);
    const beforeHead = (await simpleGit(repo).revparse(['HEAD'])).trim();
    const result = await applyCommand.execute(ctx as never, {
      flags: { 'dry-run': true, force: false, json: false, scope: 'root' },
      argv: [],
    } as never);

    expect(result).toMatchObject({ summary: expect.stringContaining('Apply current commit plan'), operations: expect.any(Array) });
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect((await simpleGit(repo).revparse(['HEAD'])).trim()).toBe(beforeHead);
    expect(await hasPlan(repo, 'root')).toBe(true);
  });

  it('APPLY-04: no plan returns validation failure without creating commits', async () => {
    const { ctx } = makeCtx(repo);
    const beforeHead = (await simpleGit(repo).revparse(['HEAD'])).trim();

    const result = await applyCommand.execute(ctx as never, { force: false, json: false, scope: 'root' } as ApplyInput);

    if (!('ok' in result) || result.ok) throw new Error('Expected apply failure result');
    expect(result.error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect((await simpleGit(repo).revparse(['HEAD'])).trim()).toBe(beforeHead);
  });

  it('APPLY-05: empty plan exits 0 without committing', async () => {
    await savePlan(repo, makePlan(repo, []), 'root');
    const { ctx } = makeCtx(repo);
    const beforeHead = (await simpleGit(repo).revparse(['HEAD'])).trim();

    const result = await applyCommand.execute(ctx as never, { force: false, json: false, scope: 'root' } as ApplyInput);

    expect(result).toMatchObject({ success: true, commits: [], errors: [] });
    expect((await simpleGit(repo).revparse(['HEAD'])).trim()).toBe(beforeHead);
  });
});
