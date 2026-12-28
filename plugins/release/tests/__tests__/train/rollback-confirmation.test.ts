import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { mockLogger } from '@kb-labs/sdk/testing';
import {
  classifyRollbackConfirmation,
  createApprovalBinding,
  planReleaseTrain,
  rollbackReleaseTrain,
  sha256Hex,
  type ReleaseDomainEventPublisher,
} from '../../../src/core/train/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-train-rb-confirm-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

function makePlan(
  repoRoot: string,
  previousPointers: Record<string, string> = {
    'platform.latest': '1.7.9',
    'marketplace.stable': '2.3.0',
  },
) {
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
    previousPointers,
  });
}

describe('rollbackReleaseTrain confirmation gating', () => {
  it('marks pointers unconfirmed and emits 0 events when pointerRestorer is omitted', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'smoke regression',
      requestedBy: 'alice@kb.labs',
      domainEventPublisher,
      logger: mockLogger(),
    });

    expect(receipt.confirmationStatus).toBe('unconfirmed');
    expect(receipt.restoredPointers['platform.latest']?.restored).toBe(false);
    expect(receipt.restoredPointers['marketplace.stable']?.restored).toBe(false);
    expect(domainEventPublisher).not.toHaveBeenCalled();
  });

  it('marks unconfirmed and emits 0 events when pointerRestorer returns restored: false', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'registry unavailable',
      requestedBy: 'alice@kb.labs',
      pointerRestorer: async () => ({ restored: false }),
      domainEventPublisher,
      logger: mockLogger(),
    });

    expect(receipt.confirmationStatus).toBe('unconfirmed');
    expect(domainEventPublisher).not.toHaveBeenCalled();
  });

  it('marks partial and emits 0 events when only some pointers are restored', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'partial rollback failure',
      requestedBy: 'alice@kb.labs',
      pointerRestorer: async (key) => ({ restored: key === 'platform.latest' }),
      domainEventPublisher,
      logger: mockLogger(),
    });

    expect(receipt.confirmationStatus).toBe('partial');
    expect(receipt.restoredPointers['platform.latest']?.restored).toBe(true);
    expect(receipt.restoredPointers['marketplace.stable']?.restored).toBe(false);
    expect(domainEventPublisher).not.toHaveBeenCalled();
  });

  it('marks unconfirmed and emits 0 events when previousPointers is empty', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot, {});
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'nothing to restore',
      requestedBy: 'alice@kb.labs',
      pointerRestorer: async () => ({ restored: true }),
      domainEventPublisher,
      logger: mockLogger(),
    });

    expect(receipt.confirmationStatus).toBe('unconfirmed');
    expect(classifyRollbackConfirmation(receipt.restoredPointers)).toBe('unconfirmed');
    expect(domainEventPublisher).not.toHaveBeenCalled();
  });

  it('propagates pointerRestorer errors and emits 0 events', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    await expect(
      rollbackReleaseTrain({
        plan,
        approval,
        reason: 'network timeout',
        requestedBy: 'alice@kb.labs',
        pointerRestorer: async () => {
          throw new Error('dist-tag update rejected');
        },
        domainEventPublisher,
        logger: mockLogger(),
      }),
    ).rejects.toThrow('dist-tag update rejected');

    expect(domainEventPublisher).not.toHaveBeenCalled();
  });

  it('marks confirmed and emits exactly one release.rolled_back event when all pointers succeed', async () => {
    const repoRoot = makeTempRoot();
    const plan = makePlan(repoRoot);
    const approval = createApprovalBinding(plan, 'alice@kb.labs');
    const domainEventPublisher = vi.fn<ReleaseDomainEventPublisher>().mockResolvedValue(undefined);

    const receipt = await rollbackReleaseTrain({
      plan,
      approval,
      reason: 'post-promotion smoke regression',
      requestedBy: 'alice@kb.labs',
      pointerRestorer: async () => ({ restored: true }),
      domainEventPublisher,
      logger: mockLogger(),
      now: new Date('2026-12-28T00:00:00.000Z'),
    });

    expect(receipt.confirmationStatus).toBe('confirmed');
    expect(domainEventPublisher).toHaveBeenCalledTimes(1);
    expect(domainEventPublisher).toHaveBeenCalledWith({
      type: 'release.rolled_back',
      version: 1,
      requestKey: receipt.receiptId,
      subject: plan.trainId,
      data: {
        trainId: plan.trainId,
        receiptId: receipt.receiptId,
        channel: 'stable',
        fromVersion: '1.8.0',
        toVersion: '1.7.9',
        reason: 'post-promotion smoke regression',
      },
    });
  });
});
