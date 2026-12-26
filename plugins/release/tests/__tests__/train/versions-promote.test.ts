import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

let activeRepoRoot = '';

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('../../../src/core/train/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/train/index.js')>();
  return {
    ...actual,
    dispatchVersionPromote: vi.fn(async (input) => {
      const matched = actual.findMatchingTrainPlan(activeRepoRoot, input.approval.planSha256);
      if (matched) {
        actual.verifyApprovalBinding(matched, input.approval);
      }
      return {
        ok: true,
        version: input.version,
        target: input.target,
        workflow: input.target === 'canary' ? 'release-deliver-canary.yml' : 'release-deliver-candidate.yml',
        runId: '99999',
        runUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/99999',
        dispatchedAt: new Date().toISOString(),
      };
    }),
  };
});

import { createApprovalBinding, planReleaseTrain, dispatchVersionPromote } from '../../../src/core/train/index.js';
import versionsPromoteCli from '../../../src/cli/commands/versions-promote.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('release versions publish CLI — sealed planSha256 binding', () => {
  it('builds a full createApprovalBinding when --plan-sha256 matches a local train manifest', async () => {
    const repoRoot = join(tmpdir(), `kb-versions-promote-${randomBytes(4).toString('hex')}`);
    tempDirs.push(repoRoot);
    mkdirSync(repoRoot, { recursive: true });
    activeRepoRoot = repoRoot;

    const commit = 'a'.repeat(40);
    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.abcdef123',
      commit,
      repoRoot,
    });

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
    expect(out.workflow).toBe('release-deliver-canary.yml');
    expect(dispatchVersionPromote).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(dispatchVersionPromote).mock.calls[0]?.[0];
    const expected = createApprovalBinding(plan, 'kirillbaranov');
    expect(callArg?.approval.planSha256).toBe(plan.planSha256);
    expect(callArg?.approval.versions).toEqual(expected.versions);
    expect(callArg?.approval.digest).toBe(expected.digest);
  });
});
