import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import {
  createApprovalBinding,
  findMatchingTrainPlan,
  planReleaseTrain,
  verifyApprovalBinding,
} from '../../../src/core/train/index.js';
import versionsPromoteCli from '../../../src/cli/commands/versions-promote.js';
import { installPathShim } from '../helpers/fixture-helpers.js';

const tempDirs: string[] = [];
const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length > 0) {
    restoreFns.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('release versions publish CLI — sealed planSha256 binding', () => {
  it('builds a full createApprovalBinding when --plan-sha256 matches a local train manifest', async () => {
    const repoRoot = join(tmpdir(), `kb-versions-promote-${randomBytes(4).toString('hex')}`);
    const binDir = join(repoRoot, '.test-bin');
    const stateFile = join(repoRoot, '.gh-dispatched');
    const logFile = join(repoRoot, '.gh-calls.jsonl');
    tempDirs.push(repoRoot);
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');

    const commit = 'a'.repeat(40);
    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.abcdef123',
      commit,
      repoRoot,
    });

    const restorePath = installPathShim(
      binDir,
      'gh',
      `
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'run' && args[1] === 'list') {
  if (!existsSync(${JSON.stringify(stateFile)})) {
    process.stdout.write('[]');
  } else {
    const now = new Date().toISOString();
    process.stdout.write(JSON.stringify([{
      databaseId: 99999,
      status: 'queued',
      conclusion: null,
      headSha: ${JSON.stringify(commit)},
      displayTitle: 'Release — deliver immutable canary',
      url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/99999',
      createdAt: now,
      updatedAt: now,
    }]));
  }
} else if (args[0] === 'workflow' && args[1] === 'run') {
  writeFileSync(${JSON.stringify(stateFile)}, '1');
} else if (args[0] === 'run' && args[1] === 'view') {
  const now = new Date().toISOString();
  process.stdout.write(JSON.stringify({
    databaseId: 99999,
    status: 'queued',
    conclusion: null,
    headSha: ${JSON.stringify(commit)},
    url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/99999',
    createdAt: now,
    updatedAt: now,
  }));
}
`,
    );
    restoreFns.push(restorePath);

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repoRoot });

    const out = (await versionsPromoteCli.execute(
      ctx as never,
      mockCLIInput({
        flags: {
          version: plan.version,
          target: 'canary',
          'candidate-run-id': '51891106248',
          'candidate-id': plan.platform.candidateId,
          commit,
          digest: 'b'.repeat(64),
          'approved-by': 'kirillbaranov',
          'plan-sha256': plan.planSha256,
          json: true,
        },
      }),
    )) as { ok: boolean; runId: string; workflow: string };

    expect(out.ok).toBe(true);
    expect(out.runId).toBe('99999');
    expect(out.workflow).toBe('release-deliver-canary.yml');

    const matched = findMatchingTrainPlan(repoRoot, plan.planSha256);
    expect(matched).not.toBeNull();
    const expected = createApprovalBinding(plan, 'kirillbaranov');
    expect(() => verifyApprovalBinding(matched!, expected)).not.toThrow();

    expect(existsSync(logFile)).toBe(true);
    const ghCalls = readFileSync(logFile, 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as string[]);
    const dispatchCall = ghCalls.find(args => args[0] === 'workflow' && args[1] === 'run');
    expect(dispatchCall).toBeDefined();
    expect(dispatchCall).toEqual(expect.arrayContaining([
      'workflow',
      'run',
      'release-deliver-canary.yml',
      '-f',
      `candidate_id=${plan.platform.candidateId}`,
      '-f',
      `version=${plan.version}`,
      '-f',
      'channel=canary',
      '-f',
      `commit_sha=${commit}`,
      '-f',
      `expected_digest=${'b'.repeat(64)}`,
    ]));
  });

  it('rejects invalid version/channel/digest/run-id/commit/repo before dispatching gh', async () => {
    const repoRoot = join(tmpdir(), `kb-versions-promote-invalid-${randomBytes(4).toString('hex')}`);
    const binDir = join(repoRoot, '.test-bin');
    const logFile = join(repoRoot, '.gh-calls.jsonl');
    tempDirs.push(repoRoot);
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');

    restoreFns.push(installPathShim(
      binDir,
      'gh',
      `require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    ));

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repoRoot });

    const base = {
      version: '2.125.0-canary.abcdef123',
      target: 'canary' as const,
      'candidate-run-id': '51891106248',
      'candidate-id': 'cand-1234567890ab',
      commit: 'a'.repeat(40),
      digest: 'b'.repeat(64),
      'approved-by': 'kirillbaranov',
      json: true,
    };

    const badCases = [
      { ...base, version: '2.125.0' }, // canary requires prerelease
      { ...base, target: 'stable' as const, version: '2.125.0-canary.abc' }, // stable forbids prerelease
      { ...base, 'candidate-run-id': 'not-digits' },
      { ...base, commit: 'short' },
      { ...base, digest: 'deadbeef' },
      { ...base, repo: 'bad/repo/extra' },
    ];

    for (const flags of badCases) {
      const out = (await versionsPromoteCli.execute(
        ctx as never,
        mockCLIInput({ flags }),
      )) as { ok: boolean; error?: { code: string } };
      expect(out.ok).toBe(false);
      expect(out.error?.code).toBe('TRAIN_VALIDATION_FAILED');
    }

    expect(existsSync(logFile)).toBe(false);
  });

  it('loads all built-in changelog templates statically', async () => {
    const { loadTemplate, BUILTIN_TEMPLATES } = await import('../../../src/changelog/templates/loader.js');
    for (const name of BUILTIN_TEMPLATES) {
      const tpl = await loadTemplate(name, process.cwd());
      expect(tpl.version).toBe('1.0');
      expect(typeof tpl.render).toBe('function');
    }
  });
});
