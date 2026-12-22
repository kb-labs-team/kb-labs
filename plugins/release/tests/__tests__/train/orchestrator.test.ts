import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  TRAIN_ROLLBACK_SCHEMA,
  type TrainTrackKind,
} from '../../../src/contracts/schema/train.schema.js';
import {
  createApprovalBinding,
  dryRunReleaseTrain,
  getReleaseTrainStatus,
  planReleaseTrain,
  resumeReleaseTrain,
  rollbackReleaseTrain,
  runReleaseTrain,
  sha256Hex,
  type TrackExecutionContext,
} from '../../../src/core/train/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-train-orch-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

function makePlan(repoRoot: string) {
  return planReleaseTrain({
    channel: 'stable',
    version: '1.8.0',
    commit: 'a'.repeat(40),
    repoRoot,
    marketplace: [
      {
        package: '@kb-labs/mind',
        kind: 'plugin',
        baseVersion: '2.4.0',
        source: 'registry',
        sha256: sha256Hex('mind-2.4.0'),
        integrity: 'sha256-mind==',
        fingerprint: 'fp-new',
        previousFingerprint: 'fp-old',
        previousVersion: '2.3.0',
        previousSha256: sha256Hex('mind-2.3.0'),
        previousIntegrity: 'sha256-mind-old==',
      },
    ],
    previousPointers: {
      'platform.latest': '1.7.9',
      'marketplace.stable': '2.3.0',
      'images.latest': '1.7.9',
    },
  });
}

describe('release train orchestrator — dry-run, approval binding, resume, rollback', () => {
  it('dry-run rehearses all 4 tracks with zero mutations and zero credentials', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const seenContexts: TrackExecutionContext[] = [];

    const result = await dryRunReleaseTrain({
      plan,
      repoRoot,
      executors: {
        marketplace: async (ctx) => {
          seenContexts.push(ctx);
          return { status: 'simulated', actions: ['sim marketplace'] };
        },
        images: async (ctx) => {
          seenContexts.push(ctx);
          return { status: 'simulated', actions: ['sim images'] };
        },
        native: async (ctx) => {
          seenContexts.push(ctx);
          return { status: 'simulated', actions: ['sim native'] };
        },
        platform: async (ctx) => {
          seenContexts.push(ctx);
          return { status: 'simulated', actions: ['sim platform'] };
        },
      },
    });

    expect(result.zeroMutations).toBe(true);
    expect(result.credentialsUsed).toBe(false);
    expect(result.tracks).toHaveLength(4);
    expect(seenContexts).toHaveLength(4);
    for (const ctx of seenContexts) {
      expect(ctx.dryRun).toBe(true);
      expect(ctx.credentialsAllowed).toBe(false);
      expect(ctx.flags).toEqual({
        dryRun: true,
        pushImages: false,
        uploadRelease: false,
        deliverCanary: false,
      });
    }
  });

  it('rejects missing, tampered planSha256, commit, channel, or version approval bindings', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const valid = createApprovalBinding(plan, 'alice@kb.labs');

    await expect(runReleaseTrain({ plan, repoRoot })).rejects.toThrow(/approval/i);
    await expect(
      runReleaseTrain({ plan, approval: { ...valid, planSha256: '0'.repeat(64) }, repoRoot }),
    ).rejects.toThrow(/planSha256/i);
    await expect(
      runReleaseTrain({ plan, approval: { ...valid, commit: 'b'.repeat(40) }, repoRoot }),
    ).rejects.toThrow(/commit/i);
    await expect(
      runReleaseTrain({ plan, approval: { ...valid, channel: 'canary' }, repoRoot }),
    ).rejects.toThrow(/channel/i);
    await expect(
      runReleaseTrain({
        plan,
        approval: { ...valid, versions: { ...valid.versions, platform: '9.9.9' } },
        repoRoot,
      }),
    ).rejects.toThrow(/versions/i);
    await expect(
      runReleaseTrain({ plan, approval: { ...valid, digest: 'f'.repeat(64) }, repoRoot }),
    ).rejects.toThrow(/digest/i);

    const ok = await runReleaseTrain({ plan, approval: valid, repoRoot });
    expect(ok.state).toBe('promoted');
    expect(ok.tracks).toHaveLength(4);
  });

  it('idempotently resumes from mid-train checkpoint without re-running completed tracks', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const calls: TrainTrackKind[] = [];

    const first = await runReleaseTrain({
      plan,
      approval,
      repoRoot,
      executors: {
        marketplace: async () => {
          calls.push('marketplace');
          return { status: 'completed', actions: ['published mind'] };
        },
        images: async () => {
          calls.push('images');
          return { status: 'completed', actions: ['pushed 8 images'] };
        },
        native: async () => {
          calls.push('native');
          throw new Error('transient notarization outage');
        },
        platform: async () => {
          calls.push('platform');
          return { status: 'completed', actions: ['promoted platform'] };
        },
      },
    });

    expect(first.state).toBe('failed');
    expect(first.checkpoint.failedTrack).toBe('native');
    expect(first.checkpoint.completedTracks).toEqual(['marketplace', 'images']);
    expect(calls).toEqual(['marketplace', 'images', 'native']);

    // Resume: marketplace and images MUST be skipped
    const resumedCalls: TrainTrackKind[] = [];
    const resumed = await resumeReleaseTrain({
      plan,
      approval,
      checkpoint: first.checkpoint,
      repoRoot,
      executors: {
        marketplace: async () => {
          resumedCalls.push('marketplace');
          return { status: 'completed', actions: ['should not run'] };
        },
        images: async () => {
          resumedCalls.push('images');
          return { status: 'completed', actions: ['should not run'] };
        },
        native: async () => {
          resumedCalls.push('native');
          return { status: 'completed', actions: ['uploaded macOS assets'] };
        },
        platform: async () => {
          resumedCalls.push('platform');
          return { status: 'completed', actions: ['promoted platform'] };
        },
      },
    });

    expect(resumed.state).toBe('promoted');
    expect(resumed.resumed).toBe(true);
    expect(resumed.skippedTracks).toEqual(['marketplace', 'images']);
    expect(resumedCalls).toEqual(['native', 'platform']);
  });

  it('records rollback receipt restoring previous pointers while preserving immutable published versions', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const restored: Array<[string, string]> = [];

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'post-promotion smoke regression',
      requestedBy: 'alice@kb.labs',
      repoRoot,
      pointerRestorer: async (key, target) => {
        restored.push([key, target]);
        return { restored: true };
      },
    });

    expect(receipt.schema).toBe(TRAIN_ROLLBACK_SCHEMA);
    expect(receipt.state).toBe('rolled-back');
    expect(restored).toEqual([
      ['platform.latest', '1.7.9'],
      ['marketplace.stable', '2.3.0'],
      ['images.latest', '1.7.9'],
    ]);
    expect(receipt.preservedImmutableVersions.map((v) => v.target)).toEqual([
      '@kb-labs/platform',
      '@kb-labs/mind',
      'studio-native-macos',
      'platform-images.json',
    ]);

    const status = getReleaseTrainStatus(repoRoot, plan.trainId);
    expect(status.state).toBe('rolled-back');
    expect(status.rollbackReceipts).toHaveLength(1);
    expect(status.rollbackReceipts[0]?.receiptId).toBe(receipt.receiptId);
  });
});
