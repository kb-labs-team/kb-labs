/**
 * Regression tests for the @kb-labs/commit pre-commit secret guard.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { simpleGit } from 'simple-git';
import { applyCommitPlan } from '../../../src/core/applier/apply.js';
import {
  detectSecretsWithLocation,
  formatSecretsReport,
} from '../../../src/core/analyzer/secrets-detector.js';
import type { CommitPlan } from '@kb-labs/commit/contracts';

// Construct fake secrets dynamically so static secret scanners never flag this test file.
const FAKE_OPENAI_PROJ = ['sk', 'proj', 'Z'.repeat(38)].join('-');
const FAKE_GH_TOKEN = ['gho', 'K'.repeat(36)].join('_');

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
    commits: [
      {
        id: 'c1',
        type: 'chore',
        scope: 'security',
        message: 'test commit',
        files,
        releaseHint: 'patch',
        breaking: false,
      },
    ],
    metadata: {
      totalFiles: files.length,
      totalCommits: 1,
      llmUsed: false,
      tokensUsed: 0,
      escalated: false,
    },
  };
}

describe('applyCommitPlan - secret guard', () => {
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'kb-commit-secret-guard-'));
    const git = simpleGit(repoRoot);
    await git.init();
    await git.addConfig('user.name', 'Test User');
    await git.addConfig('user.email', 'test@example.com');
    await writeFile(join(repoRoot, 'README.md'), 'init\n');
    await git.add('README.md');
    await git.commit('chore: init');
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  // case: S-390.3
  it('blocks secret tokens, unstages files, creates no commit, and redacts errors', async () => {
    await writeFile(join(repoRoot, 'config.ts'), `export const k = "${FAKE_OPENAI_PROJ}";\n`);
    const result = await applyCommitPlan(repoRoot, makePlan(repoRoot, ['config.ts']));

    expect(result.success).toBe(false);
    expect(result.appliedCommits).toHaveLength(0);
    expect(result.errors.join('\n')).toContain('openai-api-key');
    expect(result.errors.join('\n')).toContain('[REDACTED]');
    expect(result.errors.join('\n')).not.toContain(FAKE_OPENAI_PROJ);

    const git = simpleGit(repoRoot);
    const status = await git.status();
    expect(status.staged).toHaveLength(0);
    const log = await git.log();
    expect(log.total).toBe(1);
  });

  // case: S-390.3
  it('blocks forbidden paths and non-empty .claude/settings.json env values', async () => {
    await writeFile(join(repoRoot, '.env'), 'FOO=bar\n');
    const envResult = await applyCommitPlan(repoRoot, makePlan(repoRoot, ['.env']));
    expect(envResult.success).toBe(false);
    expect(envResult.errors.join('\n')).toContain('forbidden-path');

    await mkdir(join(repoRoot, '.kb', 'run-artifacts'), { recursive: true });
    await writeFile(join(repoRoot, '.kb', 'run-artifacts', 'report.md'), 'artifact\n');
    const artifactResult = await applyCommitPlan(
      repoRoot,
      makePlan(repoRoot, ['.kb/run-artifacts/report.md']),
    );
    expect(artifactResult.success).toBe(false);
    expect(artifactResult.errors.join('\n')).toContain('forbidden-path');

    const artifactForcedResult = await applyCommitPlan(
      repoRoot,
      makePlan(repoRoot, ['.kb/run-artifacts/report.md']),
      { force: true },
    );
    expect(artifactForcedResult.success).toBe(false);
    expect(artifactForcedResult.errors.join('\n')).toContain('forbidden-path');

    await mkdir(join(repoRoot, '.claude'), { recursive: true });
    await writeFile(
      join(repoRoot, '.claude', 'settings.json'),
      JSON.stringify({ env: { GITHUB_WORKFLOW_TOKEN: FAKE_GH_TOKEN } }, null, 2),
    );
    const settingsResult = await applyCommitPlan(
      repoRoot,
      makePlan(repoRoot, ['.claude/settings.json']),
    );
    expect(settingsResult.success).toBe(false);
    expect(settingsResult.errors.join('\n')).toContain('claude-settings-env');
    expect(settingsResult.errors.join('\n')).not.toContain(FAKE_GH_TOKEN);
  });

  // case: S-390.3
  it('allows clean commits and .env.example', async () => {
    await writeFile(join(repoRoot, '.env.example'), 'OPENAI_API_KEY="your_openai_api_key_here"\n');
    const result = await applyCommitPlan(repoRoot, makePlan(repoRoot, ['.env.example']));
    expect(result.success).toBe(true);
    expect(result.appliedCommits).toHaveLength(1);
  });

  // case: S-390.3
  it('redacts matched secrets in analyzer detectSecretsWithLocation and formatSecretsReport', () => {
    const matches = detectSecretsWithLocation(
      new Map([['src/a.ts', `const k = "${FAKE_OPENAI_PROJ}";`]]),
    );
    expect(matches.length).toBeGreaterThan(0);
    const openaiMatch = matches.find((m) => m.patternName === 'OpenAI Project Key');
    expect(openaiMatch).toBeDefined();
    expect(openaiMatch?.matchedText).toBe('[REDACTED]');
    expect(openaiMatch?.snippet).not.toContain(FAKE_OPENAI_PROJ);

    const report = formatSecretsReport(matches);
    expect(report).toContain('[REDACTED]');
    expect(report).not.toContain(FAKE_OPENAI_PROJ);
  });
});
