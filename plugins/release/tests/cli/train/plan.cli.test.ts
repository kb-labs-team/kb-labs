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
import { loadTrainManifest } from '../../../src/core/train/index.js';
import trainPlanCommand, { type TrainPlanFlags } from '../../../src/cli/commands/train/plan.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-train-plan-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:train:plan', () => {
  // audit: release-train-plan-sealed-manifest
  it('builds and persists a sealed 4-track release train manifest', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await trainPlanCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainPlanFlags>({
        flags: {
          channel: 'stable',
          version: '2.0.0',
          commit: 'b'.repeat(40),
          breaking: '@kb-labs/sdk:removed legacy helper',
          json: false,
        },
      }),
    )) as { trainId: string; planSha256: string; channel: string; version: string };

    expect(res.channel).toBe('stable');
    expect(res.version).toBe('2.0.0');
    expect(res.planSha256).toMatch(/^[a-f0-9]{64}$/);
    const persisted = loadTrainManifest(cwd, res.trainId);
    expect(persisted?.planSha256).toBe(res.planSha256);
    expect(sideBox).toHaveBeenCalled();
  });

  // audit: release-train-plan-invalid-version
  it('returns formatted error envelope when version or commit is invalid', async () => {
    const { ui } = createCapturedUI();
    const res = await trainPlanCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<TrainPlanFlags>({
        flags: {
          channel: 'stable',
          version: 'not-a-semver',
          commit: 'bad-sha',
          json: true,
        },
      }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: expect.any(String), hint: expect.any(String) } });
  });
});
