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
import { planReleaseTrain } from '../../../src/core/train/index.js';
import trainDryRunCommand, { type TrainDryRunFlags } from '../../../src/cli/commands/train/dry-run.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-train-dry-run-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:train:dry:run', () => {
  // audit: release-train-dry-run-missing
  it('returns TRAIN_NOT_FOUND when the requested train manifest does not exist', async () => {
    const { ui } = createCapturedUI();
    const res = await trainDryRunCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainDryRunFlags>({ flags: { plan: 'tr-missing', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'TRAIN_NOT_FOUND' } });
  });

  // audit: release-train-dry-run-zero-mutations
  it('rehearses all 4 tracks with zero mutations and zero credentials', async () => {
    const manifest = planReleaseTrain({
      channel: 'stable',
      version: '1.9.0',
      commit: 'a'.repeat(40),
      repoRoot: cwd,
    });

    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await trainDryRunCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainDryRunFlags>({ flags: { plan: manifest.trainId, json: false } }),
    );

    expect(res).toMatchObject({
      trainId: manifest.trainId,
      zeroMutations: true,
      credentialsUsed: false,
    });
    expect((res as { tracks: unknown[] }).tracks).toHaveLength(4);
    expect(sideBox).toHaveBeenCalled();
  });
});
