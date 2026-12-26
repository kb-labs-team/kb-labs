import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { ILLM } from '@kb-labs/sdk';
import {
  dryRunReleaseTrain,
  generateTrainChangelog,
  loadTrainManifest,
  planReleaseTrain,
  renderCompatibilityMatrixMarkdown,
  sha256Hex,
  verifyPlanSha256,
} from '../../../src/core/train/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempRepo(): { repoRoot: string; fromSha: string; toSha: string } {
  const repoRoot = join(tmpdir(), `kb-train-changelog-${randomBytes(4).toString('hex')}`);
  tempDirs.push(repoRoot);
  mkdirSync(repoRoot, { recursive: true });
  execSync('git init -q', { cwd: repoRoot });
  execSync('git config user.email "test@kb.local"', { cwd: repoRoot });
  execSync('git config user.name "KB Test"', { cwd: repoRoot });

  writeFileSync(join(repoRoot, 'README.md'), 'init\n');
  execSync('git add -A && git commit -q -m "chore: initial commit"', { cwd: repoRoot });
  const fromSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf-8' }).trim();

  mkdirSync(join(repoRoot, 'plugins', 'mind'), { recursive: true });
  writeFileSync(join(repoRoot, 'plugins', 'mind', 'index.ts'), 'export const x = 1;\n');
  execSync('git add -A && git commit -q -m "feat(@kb-labs/mind): add search ranking"', { cwd: repoRoot });

  mkdirSync(join(repoRoot, 'studio', 'native'), { recursive: true });
  writeFileSync(join(repoRoot, 'studio', 'native', 'app.swift'), '// native\n');
  execSync('git add -A && git commit -q -m "feat(native): add menu bar icon"', { cwd: repoRoot });
  const toSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf-8' }).trim();

  return { repoRoot, fromSha, toSha };
}

describe('release train changelog — deterministic generation, fallback, & compatibility matrix', () => {
  it('generates identical deterministic changelogSha256 and groups commits by track', async () => {
    const { repoRoot, fromSha, toSha } = createTempRepo();
    const plan = planReleaseTrain({
      channel: 'canary',
      version: '1.8.0-canary.1',
      commit: toSha,
      previousCommit: fromSha,
      repoRoot,
      marketplace: [
        {
          package: '@kb-labs/mind',
          kind: 'plugin',
          baseVersion: '2.4.0',
          source: 'registry',
          sha256: sha256Hex('mind-pkg'),
          integrity: 'sha256-mind==',
          fingerprint: 'fp-mind-2',
          platformRange: '^1.8.0',
        },
      ],
    });

    const c1 = await generateTrainChangelog({ plan, repoRoot, from: fromSha, to: toSha });
    const c2 = await generateTrainChangelog({ plan, repoRoot, from: fromSha, to: toSha });

    expect(c1.changelogSha256).toBe(c2.changelogSha256);
    expect(c1.usedLlm).toBe(false);
    expect(c1.json.tracks.marketplace.length).toBeGreaterThanOrEqual(1);
    expect(c1.json.tracks.native.length).toBeGreaterThanOrEqual(1);
    expect(c1.markdown).toContain('## Breaking Changes');
    expect(c1.markdown).toContain('## Compatibility Matrix');
  });

  it('falls back deterministically when LLM is unavailable or throws', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.8.0',
      commit: 'c'.repeat(40),
      previousCommit: 'd'.repeat(40),
    });

    const missingLlm = await generateTrainChangelog({
      plan,
      useLlm: true,
      commits: [{ sha: '1'.repeat(40), type: 'feat', scope: 'platform', subject: 'add train core' }],
    });
    expect(missingLlm.usedLlm).toBe(false);
    expect(missingLlm.llmFallbackReason).toMatch(/unavailable/i);
    expect(missingLlm.markdown).toContain('add train core');

    const fakeToken = ['ghp', '1234567890abcdefghijklmnop'].join('_');
    const failingLlm: ILLM = {
      async complete() {
        throw new Error(`upstream 503 with token ${fakeToken}`);
      },
      stream() {
        throw new Error('not implemented');
      },
      getProtocolCapabilities() {
        return { cache: { supported: false }, stream: { supported: false } };
      },
    };
    const degraded = await generateTrainChangelog({
      plan,
      useLlm: true,
      llm: failingLlm,
      commits: [{ sha: '1'.repeat(40), type: 'feat', scope: 'platform', subject: 'add train core' }],
    });
    expect(degraded.usedLlm).toBe(false);
    expect(degraded.llmFallbackReason).not.toContain('ghp_');
    expect(degraded.llmFallbackReason).toContain('[REDACTED]');
    expect(degraded.markdown).toContain('add train core');
  });

  it('renders Markdown Compatibility Matrix table identically to machine-readable compatibilityMatrix', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '2.0.0',
      sdkVersion: '2.0.0',
      commit: 'e'.repeat(40),
      previousCommit: 'f'.repeat(40),
      marketplace: [
        {
          package: '@kb-labs/mind',
          kind: 'plugin',
          baseVersion: '3.0.0',
          source: 'registry',
          sha256: sha256Hex('mind-3'),
          integrity: 'sha256-m3==',
          fingerprint: 'fp-m3',
          platformRange: '^2.0.0',
          sdkRange: '^2.0.0',
        },
      ],
      breakingChanges: [
        {
          target: '@kb-labs/mind',
          breaking: true,
          reason: 'New index contract',
          migrationHint: 'Run kb mind rebuild',
        },
      ],
    });

    const result = await generateTrainChangelog({
      plan,
      commits: [{ sha: '2'.repeat(40), type: 'feat', scope: '@kb-labs/mind', subject: 'new index format' }],
    });

    const expectedTable = renderCompatibilityMatrixMarkdown(result.compatibilityMatrix);
    expect(result.markdown).toContain(expectedTable);

    // Every machine-readable entry appears as an exact row matching status, breaking flag, range, and hint
    for (const entry of result.compatibilityMatrix.entries) {
      expect(result.markdown).toContain(`| \`${entry.target}\` | ${entry.kind} | \`${entry.version}\` | \`${entry.platformRange}\` |`);
      expect(result.markdown).toContain(`| ${entry.status} | ${entry.breaking ? 'yes' : 'no'} |`);
    }
    expect(result.markdown).toContain('Run kb mind rebuild');
  });

  it('preserves sealed plan.changelog range and planSha256 when changelog resolves a prior tag', async () => {
    const { repoRoot, fromSha, toSha } = createTempRepo();
    execSync(`git tag v2.122.0-binaries ${fromSha}`, { cwd: repoRoot });

    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.test',
      commit: toSha,
      repoRoot,
    });
    expect(verifyPlanSha256(plan)).toBe(true);
    expect(plan.changelog.from).not.toBe('v2.122.0-binaries');

    const changelog = await generateTrainChangelog({ plan, repoRoot });
    expect(changelog.range.from).toBe('v2.122.0-binaries');
    expect(changelog.range.to).toBe(toSha);

    const reloaded = loadTrainManifest(repoRoot, plan.trainId);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.changelog.from).toBe(plan.changelog.from);
    expect(reloaded!.changelog.to).toBe(plan.changelog.to);
    expect(reloaded!.changelog.sha256).toBe(changelog.changelogSha256);
    expect(verifyPlanSha256(reloaded!)).toBe(true);

    const dryRun = await dryRunReleaseTrain({ plan: reloaded!, repoRoot });
    expect(dryRun.zeroMutations).toBe(true);
  });
});
