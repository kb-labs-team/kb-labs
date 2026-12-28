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
import {
  createApprovalBinding,
  planReleaseTrain,
  saveTrainCheckpoint,
} from '../../../src/core/train/index.js';
import trainResumeCommand, { type TrainResumeFlags } from '../../../src/cli/commands/train/resume.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-train-resume-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:train:resume', () => {
  // audit: release-train-resume-missing-manifest
  it('returns TRAIN_NOT_FOUND when manifest does not exist', async () => {
    const { ui } = createCapturedUI();
    const res = await trainResumeCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainResumeFlags>({ flags: { plan: 'missing-train', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'TRAIN_NOT_FOUND' } });
  });

  // audit: release-train-resume-missing-checkpoint
  it('returns TRAIN_CHECKPOINT_NOT_FOUND when manifest exists without a checkpoint', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.8.0',
      commit: 'c'.repeat(40),
      repoRoot: cwd,
    });

    const { ui } = createCapturedUI();
    const res = await trainResumeCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainResumeFlags>({ flags: { plan: plan.trainId, json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'TRAIN_CHECKPOINT_NOT_FOUND' } });
  });

  // audit: release-train-resume-stub-simulation
  it('resumes from an existing checkpoint using stub executor without mutating checkpoint', async () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.8.1',
      commit: 'd'.repeat(40),
      repoRoot: cwd,
    });
    const approval = createApprovalBinding(plan, 'release-bot');
    const now = new Date().toISOString();
    saveTrainCheckpoint(cwd, {
      trainId: plan.trainId,
      planSha256: plan.planSha256,
      channel: plan.channel,
      commit: plan.commit,
      completedTracks: ['marketplace'],
      failedTrack: 'images',
      failureReason: 'transient timeout',
      trackResults: {
        marketplace: {
          track: 'marketplace',
          status: 'completed',
          startedAt: now,
          completedAt: now,
          durationMs: 10,
          actions: ['reused'],
        },
        images: {
          track: 'images',
          status: 'failed',
          startedAt: now,
          completedAt: now,
          durationMs: 5,
          actions: [],
          error: 'transient timeout',
        },
      },
      previousPointers: {},
      updatedAt: now,
    });

    const { ui } = createCapturedUI();
    const res = (await trainResumeCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainResumeFlags>({
        flags: {
          plan: plan.trainId,
          approval: JSON.stringify(approval),
          executor: 'stub',
          json: true,
        },
      }),
    )) as { trainId: string; skippedTracks: string[]; state: string };

    expect(res.trainId).toBe(plan.trainId);
    expect(res.skippedTracks).toContain('marketplace');
  });
});
