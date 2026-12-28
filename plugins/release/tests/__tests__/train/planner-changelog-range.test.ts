import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateTrainChangelog } from '../../../src/core/train/changelog.js';
import { verifyPlanSha256 } from '../../../src/core/train/manifest.js';
import { planReleaseTrain } from '../../../src/core/train/planner.js';

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  }).trim();
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-train-changelog-range-'));
  git(dir, ['init', '-b', 'master']);
  return dir;
}

function commitFile(dir: string, name: string, content: string, message: string, dateIso: string): string {
  writeFileSync(join(dir, name), content, 'utf8');
  git(dir, ['add', name]);
  git(dir, ['commit', '-m', message], {
    GIT_AUTHOR_DATE: dateIso,
    GIT_COMMITTER_DATE: dateIso,
  });
  return git(dir, ['rev-parse', 'HEAD']);
}

describe('generateTrainChangelog prior tag resolution', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves v2.123.0-binaries for stable while skipping canary tags and preserving planSha256', async () => {
    const dir = makeTempRepo();
    tempDirs.push(dir);

    commitFile(dir, 'a.txt', '1\n', 'feat: initial', '2026-12-20T10:00:00Z');
    git(dir, ['tag', 'v2.123.0-binaries']);

    commitFile(dir, 'b.txt', '2\n', 'fix: canary fix', '2026-12-22T10:00:00Z');
    git(dir, ['tag', 'v2.124.0-canary.abc123-binaries']);

    const head = commitFile(dir, 'c.txt', '3\n', 'feat: stable change', '2026-12-24T10:00:00Z');

    const stablePlan = planReleaseTrain({
      channel: 'stable',
      version: '2.124.0',
      commit: head,
      repoRoot: dir,
    });
    expect(verifyPlanSha256(stablePlan)).toBe(true);
    expect(stablePlan.changelog.from).toBe(`${head.slice(0, 7)}~1`);

    const stableChangelog = await generateTrainChangelog({ plan: stablePlan, repoRoot: dir });
    expect(stableChangelog.range.from).toBe('v2.123.0-binaries');
    expect(stableChangelog.range.to).toBe(head);
    expect(verifyPlanSha256(stablePlan)).toBe(true);

    const canaryPlan = planReleaseTrain({
      channel: 'canary',
      version: '2.124.0-canary.def456',
      commit: head,
      repoRoot: dir,
    });
    const canaryChangelog = await generateTrainChangelog({ plan: canaryPlan, repoRoot: dir });
    expect(canaryChangelog.range.from).toBe('v2.124.0-canary.abc123-binaries');
    expect(canaryChangelog.range.to).toBe(head);
  });

  it('falls back to platform-v* tags for stable when no -binaries tag exists', async () => {
    const dir = makeTempRepo();
    tempDirs.push(dir);

    commitFile(dir, 'a.txt', '1\n', 'feat: initial', '2026-12-20T10:00:00Z');
    git(dir, ['tag', 'platform-v2.122.0']);

    const head = commitFile(dir, 'b.txt', '2\n', 'feat: next', '2026-12-21T10:00:00Z');

    const plan = planReleaseTrain({
      channel: 'stable',
      version: '2.123.0',
      commit: head,
      repoRoot: dir,
    });
    const changelog = await generateTrainChangelog({ plan, repoRoot: dir });
    expect(changelog.range.from).toBe('platform-v2.122.0');
    expect(changelog.range.to).toBe(head);
  });
});
