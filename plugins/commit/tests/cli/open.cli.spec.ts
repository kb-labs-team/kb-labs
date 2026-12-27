import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { simpleGit } from 'simple-git';
import { createCapturedUI, createTestContext } from '@kb-labs/sdk/testing';
import { getCurrentPlanPath, savePlan } from '../../src/core/index.js';
import type { CommitPlan } from '../../src/contracts/index.js';
import commitOpenCommand from '../../src/cli/commands/open.js';

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-open-cli-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await writeFile(join(dir, 'README.md'), '# fixture\n');
  await git.add('README.md');
  await git.commit('chore: initial commit');
  return dir;
}

function makePlan(repoRoot: string, file: string): CommitPlan {
  return {
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    repoRoot,
    gitStatus: { staged: [], unstaged: [], untracked: [file] },
    commits: [
      {
        id: 'c1',
        type: 'feat',
        message: 'add feature file',
        files: [file],
        releaseHint: 'minor',
        breaking: false,
      },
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

describe('commit:open', () => {
  it('points to the published command when no plan exists', async () => {
    const { ctx, captured } = makeCtx(repo);
    const result = await commitOpenCommand.execute(ctx as never, {});

    expect(result).toMatchObject({ hasPlan: false });
    expect(captured.infos.map((entry) => entry.message).join('\n'))
      .toContain('Run `kb commit plan create` to create one.');
  });

  it('returns the persisted plan and staleness status in JSON mode', async () => {
    await writeFile(join(repo, 'feature.ts'), 'export const feature = true;\n');
    await savePlan(repo, makePlan(repo, 'feature.ts'), 'root');

    const { ctx } = makeCtx(repo);
    const result = await commitOpenCommand.execute(ctx as never, { json: true });

    expect(result).toMatchObject({
      hasPlan: true,
      stale: false,
      planPath: getCurrentPlanPath(repo, 'root'),
      plan: { commits: [expect.objectContaining({ id: 'c1', type: 'feat', message: 'add feature file' })] },
    });
  });

  it('returns a structured failure when plan.json is invalid JSON', async () => {
    const planPath = getCurrentPlanPath(repo, 'root');
    await mkdir(dirname(planPath), { recursive: true });
    await writeFile(planPath, '{ invalid json');

    const { ctx } = makeCtx(repo);
    const result = await commitOpenCommand.execute(ctx as never, { json: true });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_UNEXPECTED',
        message: 'An unexpected error occurred.',
        correlationId: expect.any(String),
      },
    });
  });
});
