import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { createApprovalBinding, planReleaseTrain } from '../../../src/core/train/index.js';
import trainRunCommand, { type TrainRunFlags } from '../../../src/cli/commands/train/run.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-train-run-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:train:run', () => {
  // audit: release-train-run-missing-manifest
  it('returns TRAIN_NOT_FOUND when train manifest is missing', async () => {
    const { ui } = createCapturedUI();
    const res = await trainRunCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainRunFlags>({ flags: { plan: 'tr-none', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'TRAIN_NOT_FOUND' } });
  });

  // audit: release-train-run-requires-approval
  it('fails closed when approval binding is omitted', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.9.1',
      commit: 'e'.repeat(40),
      repoRoot: cwd,
    });

    const { ui } = createCapturedUI();
    const res = await trainRunCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainRunFlags>({ flags: { plan: plan.trainId, executor: 'stub', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'TRAIN_APPROVAL_REQUIRED' } });
  });

  // audit: release-train-run-approved-stub
  it('executes approved train in stub simulation mode across all 4 tracks', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.9.2',
      commit: 'f'.repeat(40),
      repoRoot: cwd,
    });
    const approval = createApprovalBinding(plan, 'release-owner');

    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await trainRunCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainRunFlags>({
        flags: {
          plan: plan.trainId,
          approval: JSON.stringify(approval),
          executor: 'stub',
          json: false,
        },
      }),
    )) as { trainId: string; planSha256: string; tracks: Array<{ status: string }> };

    expect(res.trainId).toBe(plan.trainId);
    expect(res.planSha256).toBe(plan.planSha256);
    expect(res.tracks).toHaveLength(4);
    expect(res.tracks.every((t) => t.status === 'simulated')).toBe(true);
    expect(sideBox).toHaveBeenCalled();
  });
});
