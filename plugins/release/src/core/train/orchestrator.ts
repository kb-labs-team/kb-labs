/**
 * Unified Release Train Orchestrator.
 *
 * Implements:
 *  - `dryRunReleaseTrain`: non-mutating 4-track rehearsal with zero credentials
 *  - `runReleaseTrain`: approval-bound live execution with checkpointing
 *  - `resumeReleaseTrain`: idempotent continuation from a mid-train checkpoint
 *  - `rollbackReleaseTrain`: approval-bound rollback receipt restoring previous
 *    pointers without mutating/deleting immutable published versions
 */

import type {
  ReleaseTrainCheckpoint,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  RollbackConfirmationStatus,
  TrackExecutionResult,
  TrainDryRunOutput,
  TrainEvidenceItem,
  TrainRunOutput,
  TrainTrackKind,
} from '../../contracts/schema/train.schema.js';
import {
  createRollbackReceipt,
  redactCredentialText,
  sha256Hex,
  verifyApprovalBinding,
  verifyPlanSha256,
} from './manifest.js';
import {
  saveRollbackReceipt,
  saveTrainCheckpoint,
  saveTrainDryRun,
  saveTrainManifest,
} from './store.js';
import {
  ReleaseTrainError,
  TRAIN_EXECUTION_ORDER,
  type DryRunReleaseTrainInput,
  type ResumeReleaseTrainInput,
  type RollbackReleaseTrainInput,
  type RunReleaseTrainInput,
  type TrackExecutionContext,
  type TrackExecutor,
} from './types.js';

function defaultTrackExecutor(track: TrainTrackKind): TrackExecutor {
  return async (ctx: TrackExecutionContext) => {
    const { plan, dryRun } = ctx;
    const prefix = dryRun ? '[DRY-RUN] ' : '';

    switch (track) {
      case 'marketplace': {
        if (plan.marketplace.published.length === 0) {
          return {
            status: 'skipped',
            actions: [`${prefix}No changed Marketplace packages; reused ${plan.marketplace.reused.length} exact pin(s)`],
          };
        }
        return {
          status: dryRun ? 'simulated' : 'completed',
          digest: sha256Hex(`marketplace:${plan.trainId}:${plan.marketplace.published.map((p) => `${p.package}@${p.version}`).join(',')}`),
          actions: [
            `${prefix}Preflight ${plan.marketplace.published.length} changed Marketplace package(s) (dry_run=${dryRun})`,
            ...plan.marketplace.published.map(
              (pkg) => `${prefix}Publish ${pkg.package}@${pkg.version} to ${pkg.source}`,
            ),
            ...(plan.marketplace.reused.length > 0
              ? [`${prefix}Reuse ${plan.marketplace.reused.length} unchanged exact pin(s)`]
              : []),
          ],
        };
      }
      case 'images': {
        return {
          status: dryRun ? 'simulated' : 'completed',
          digest: sha256Hex(`images:${plan.trainId}:${plan.images.images.join(',')}:${plan.images.tags.join(',')}`),
          actions: [
            `${prefix}Build ${plan.images.count} GHCR images (push_images=${ctx.flags.pushImages})`,
            `${prefix}Apply tags: ${plan.images.tags.join(', ')}`,
            `${prefix}Emit preview/sealed ${plan.images.manifest}`,
          ],
        };
      }
      case 'native': {
        return {
          status: dryRun ? 'simulated' : 'completed',
          digest: sha256Hex(`native:${plan.trainId}:${plan.native.assets.join(',')}`),
          actions: [
            `${prefix}Build macOS Studio native assets (upload_release=${ctx.flags.uploadRelease}, prerelease=${plan.native.prerelease})`,
            `${prefix}Verify assets: ${plan.native.assets.join(', ')}`,
            `${prefix}Emit ${plan.native.manifest}`,
          ],
        };
      }
      case 'platform': {
        return {
          status: dryRun ? 'simulated' : 'completed',
          digest: sha256Hex(`platform:${plan.trainId}:${plan.platform.candidateId}`),
          actions: [
            `${prefix}Verify platform candidate ${plan.platform.candidateId} (deliver_canary=${ctx.flags.deliverCanary})`,
            `${prefix}Stage npm dist-tag "${plan.platform.distTag}" at ${plan.platform.version}`,
            `${prefix}Advance platform binary pointer last after verification`,
          ],
        };
      }
    }
  };
}

/**
 * Rehearse all 4 tracks with strictly non-mutating flags and zero credentials.
 */
export async function dryRunReleaseTrain(
  input: DryRunReleaseTrainInput,
): Promise<TrainDryRunOutput> {
  const { plan, executors, repoRoot, logger } = input;

  if (!verifyPlanSha256(plan)) {
    throw new ReleaseTrainError(
      'TRAIN_PLAN_TAMPERED',
      `Release train manifest "${plan.trainId}" failed planSha256 integrity verification.`,
    );
  }

  const startedTotal = Date.now();
  const tracks: TrackExecutionResult[] = [];
  const simulatedActions: string[] = [];
  const evidence: TrainEvidenceItem[] = [];

  for (const track of TRAIN_EXECUTION_ORDER) {
    const startedAt = new Date();
    const executor = executors?.[track] ?? defaultTrackExecutor(track);
    const result = await executor({
      plan,
      dryRun: true,
      credentialsAllowed: false,
      flags: {
        dryRun: true,
        pushImages: false,
        uploadRelease: false,
        deliverCanary: false,
      },
      logger,
    });
    const completedAt = new Date();
    const entry: TrackExecutionResult = {
      track,
      status: result.status === 'skipped' ? 'skipped' : 'simulated',
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
      ...(result.digest ? { digest: result.digest } : {}),
      actions: result.actions,
    };
    tracks.push(entry);
    simulatedActions.push(...result.actions);
    evidence.push({
      name: `dry-run:${track}`,
      kind: 'rehearsal',
      ...(result.digest ? { sha256: result.digest } : {}),
      detail: `${entry.status} (${entry.actions.length} action(s))`,
    });
  }

  const output: TrainDryRunOutput = {
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    channel: plan.channel,
    zeroMutations: true,
    credentialsUsed: false,
    tracks,
    simulatedActions,
    evidence,
    durationMs: Math.max(0, Date.now() - startedTotal),
  };

  if (repoRoot) {
    saveTrainDryRun(repoRoot, output);
    const updated: ReleaseTrainManifest = {
      ...plan,
      evidence: [...plan.evidence, ...evidence],
      state: plan.state === 'promoted' ? plan.state : 'rehearsed',
      updatedAt: new Date().toISOString(),
    };
    saveTrainManifest(repoRoot, updated);
  }

  logger?.info?.('Release train dry-run completed', {
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    zeroMutations: true,
    credentialsUsed: false,
  });

  return output;
}

async function executeTrainFromCheckpoint(params: {
  plan: ReleaseTrainManifest;
  checkpoint: ReleaseTrainCheckpoint;
  resumed: boolean;
  executors?: RunReleaseTrainInput['executors'];
  repoRoot?: string;
  logger?: RunReleaseTrainInput['logger'];
  now?: Date;
}): Promise<TrainRunOutput> {
  const { plan, executors, repoRoot, logger } = params;
  const checkpoint: ReleaseTrainCheckpoint = {
    ...params.checkpoint,
    completedTracks: [...params.checkpoint.completedTracks],
    trackResults: { ...params.checkpoint.trackResults },
    failedTrack: undefined,
    failureReason: undefined,
    updatedAt: (params.now ?? new Date()).toISOString(),
  };

  const completedSet = new Set<TrainTrackKind>(checkpoint.completedTracks);
  const skippedTracks: TrainTrackKind[] = [];
  const tracks: TrackExecutionResult[] = [];
  const executedTracks: TrackExecutionResult[] = [];
  let requiresPromotion = false;
  let failureMessage: string | undefined;

  for (const track of TRAIN_EXECUTION_ORDER) {
    if (completedSet.has(track)) {
      skippedTracks.push(track);
      const prior = checkpoint.trackResults[track];
      if (prior) {
        tracks.push(prior);
      }
      continue;
    }

    const startedAt = new Date();
    const executor = executors?.[track] ?? defaultTrackExecutor(track);
    try {
      const result = await executor({
        plan,
        dryRun: false,
        credentialsAllowed: true,
        flags: {
          dryRun: false,
          pushImages: true,
          uploadRelease: true,
          deliverCanary: plan.channel === 'canary',
        },
        logger,
      });
      const completedAt = new Date();
      const trackResult: TrackExecutionResult = {
        track,
        status: result.status,
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        ...(result.digest ? { digest: result.digest } : {}),
        actions: result.actions,
      };
      if (result.requiresPromotion) {
        requiresPromotion = true;
      }
      tracks.push(trackResult);
      executedTracks.push(trackResult);
      checkpoint.trackResults[track] = trackResult;
      if (trackResult.status === 'completed' || trackResult.status === 'skipped') {
        checkpoint.completedTracks.push(track);
        completedSet.add(track);
      }
      checkpoint.updatedAt = completedAt.toISOString();

      if (repoRoot) {
        saveTrainCheckpoint(repoRoot, checkpoint);
      }
    } catch (err) {
      const completedAt = new Date();
      failureMessage = redactCredentialText(err instanceof Error ? err.message : String(err));
      const failedResult: TrackExecutionResult = {
        track,
        status: 'failed',
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        actions: [],
        error: failureMessage,
      };
      tracks.push(failedResult);
      checkpoint.trackResults[track] = failedResult;
      checkpoint.failedTrack = track;
      checkpoint.failureReason = failureMessage;
      checkpoint.updatedAt = completedAt.toISOString();

      if (repoRoot) {
        saveTrainCheckpoint(repoRoot, checkpoint);
      }
      break;
    }
  }

  const finalState: ReleaseTrainManifest['state'] = failureMessage
    ? 'failed'
    : tracks.some((t) => t.status === 'pending')
      ? 'running'
      : executedTracks.some((t) => t.status === 'simulated')
        ? 'rehearsed'
        : requiresPromotion
          ? 'approved'
          : 'promoted';
  const updatedManifest: ReleaseTrainManifest = {
    ...plan,
    state: finalState,
    evidence: [
      ...plan.evidence,
      ...tracks
        .filter((t) => t.status === 'completed' || t.status === 'skipped')
        .map((t) => ({
          name: `run:${t.track}`,
          kind: 'execution',
          ...(t.digest ? { sha256: t.digest } : {}),
          detail: t.status,
        })),
    ],
    updatedAt: checkpoint.updatedAt,
  };

  if (repoRoot) {
    saveTrainManifest(repoRoot, updatedManifest);
  }

  logger?.info?.(
    failureMessage ? 'Release train execution paused on failure' : 'Release train promoted',
    {
      trainId: plan.trainId,
      planSha256: plan.planSha256,
      state: finalState,
      resumed: params.resumed,
      skippedTracks,
      ...(checkpoint.failedTrack ? { failedTrack: checkpoint.failedTrack } : {}),
    },
  );

  return {
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    state: finalState,
    resumed: params.resumed,
    skippedTracks,
    tracks,
    checkpoint,
    manifest: updatedManifest,
    ...(failureMessage ? { error: failureMessage } : {}),
  };
}

/**
 * Execute a release train after verifying explicit human approval bound to
 * `{ planSha256, commit, channel, versions }`.
 */
export async function runReleaseTrain(input: RunReleaseTrainInput): Promise<TrainRunOutput> {
  verifyApprovalBinding(input.plan, input.approval);

  const initialCheckpoint: ReleaseTrainCheckpoint = input.checkpoint ?? {
    trainId: input.plan.trainId,
    planSha256: input.plan.planSha256,
    channel: input.plan.channel,
    commit: input.plan.commit,
    completedTracks: [],
    trackResults: {},
    previousPointers: { ...input.plan.previousPointers },
    updatedAt: (input.now ?? new Date()).toISOString(),
  };

  return executeTrainFromCheckpoint({
    plan: input.plan,
    checkpoint: initialCheckpoint,
    resumed: Boolean(input.checkpoint && input.checkpoint.completedTracks.length > 0),
    executors: input.executors,
    repoRoot: input.repoRoot,
    logger: input.logger,
    now: input.now,
  });
}

/**
 * Idempotently resume a release train from its persisted checkpoint, skipping
 * tracks already marked completed.
 */
export async function resumeReleaseTrain(
  input: ResumeReleaseTrainInput,
): Promise<TrainRunOutput> {
  verifyApprovalBinding(input.plan, input.approval);

  if (input.checkpoint.trainId !== input.plan.trainId) {
    throw new ReleaseTrainError(
      'TRAIN_CHECKPOINT_MISMATCH',
      `Checkpoint trainId "${input.checkpoint.trainId}" does not match plan "${input.plan.trainId}".`,
    );
  }
  if (input.checkpoint.planSha256 !== input.plan.planSha256) {
    throw new ReleaseTrainError(
      'TRAIN_CHECKPOINT_MISMATCH',
      `Checkpoint planSha256 does not match sealed plan "${input.plan.trainId}".`,
    );
  }

  return executeTrainFromCheckpoint({
    plan: input.plan,
    checkpoint: input.checkpoint,
    resumed: true,
    executors: input.executors,
    repoRoot: input.repoRoot,
    logger: input.logger,
    now: input.now,
  });
}

/**
 * Classify whether rollback pointer restoration was actually confirmed.
 * Returns `'confirmed'` only when at least one pointer was targeted and every
 * pointer returned `restored === true`.
 */
export function classifyRollbackConfirmation(
  restoredPointers: ReleaseTrainRollbackReceipt['restoredPointers'],
): RollbackConfirmationStatus {
  const entries = Object.values(restoredPointers);
  if (entries.length === 0) {
    return 'unconfirmed';
  }
  const confirmedCount = entries.filter((entry) => entry.restored === true).length;
  if (confirmedCount === entries.length) {
    return 'confirmed';
  }
  if (confirmedCount > 0) {
    return 'partial';
  }
  return 'unconfirmed';
}

/**
 * Record a structured rollback receipt restoring previous channel pointers
 * without mutating, unpublishing, or deleting any immutable published version.
 */
export async function rollbackReleaseTrain(
  input: RollbackReleaseTrainInput,
): Promise<ReleaseTrainRollbackReceipt> {
  verifyApprovalBinding(input.plan, input.approval);

  const { plan, reason, requestedBy, pointerRestorer, domainEventPublisher, repoRoot, logger, now } = input;
  const restoredPointers: ReleaseTrainRollbackReceipt['restoredPointers'] = {};

  for (const [pointerKey, previousValue] of Object.entries(plan.previousPointers)) {
    let restored = false;
    if (pointerRestorer) {
      const outcome = await pointerRestorer(pointerKey, previousValue, plan);
      restored = outcome.restored === true;
    }
    restoredPointers[pointerKey] = {
      previous: plan.version,
      restoredTo: previousValue,
      restored,
    };
  }

  const confirmationStatus = classifyRollbackConfirmation(restoredPointers);

  // Immutable versions across every track are explicitly preserved — never deleted.
  const preservedImmutableVersions: ReleaseTrainRollbackReceipt['preservedImmutableVersions'] = [
    {
      track: 'platform',
      target: '@kb-labs/platform',
      version: plan.platform.version,
      reason: 'Published platform versions are immutable; only channel pointers move.',
    },
    ...plan.marketplace.published.map((pkg) => ({
      track: 'marketplace' as const,
      target: pkg.package,
      version: pkg.version,
      reason: 'Published Marketplace versions are immutable; channel pointer restored.',
    })),
    {
      track: 'native',
      target: 'studio-native-macos',
      version: plan.native.version,
      reason: 'Published native release assets are immutable.',
    },
    {
      track: 'images',
      target: plan.images.manifest,
      version: plan.version,
      reason: 'Published container image tags and digests are immutable.',
    },
  ];

  const redactedReason = redactCredentialText(reason);
  const receipt = createRollbackReceipt({
    trainId: plan.trainId,
    planSha256: plan.planSha256,
    reason: redactedReason,
    requestedBy,
    restoredPointers,
    confirmationStatus,
    preservedImmutableVersions,
    now,
  });

  if (repoRoot) {
    saveRollbackReceipt(repoRoot, receipt);
    const updatedManifest: ReleaseTrainManifest = {
      ...plan,
      state: 'rolled-back',
      updatedAt: receipt.rolledBackAt,
    };
    saveTrainManifest(repoRoot, updatedManifest);
  }

  if (domainEventPublisher && confirmationStatus === 'confirmed') {
    const toVersion =
      plan.previousPointers['platform.latest'] ??
      Object.values(restoredPointers)[0]?.restoredTo ??
      '';
    await domainEventPublisher({
      type: 'release.rolled_back',
      version: 1,
      requestKey: receipt.receiptId,
      subject: plan.trainId,
      data: {
        trainId: plan.trainId,
        receiptId: receipt.receiptId,
        channel: plan.channel,
        fromVersion: plan.version,
        toVersion,
        reason: redactedReason,
      },
    });
  }

  logger?.info?.('Release train rollback receipt recorded', {
    trainId: plan.trainId,
    receiptId: receipt.receiptId,
    confirmationStatus,
    restoredPointerCount: Object.keys(restoredPointers).length,
    preservedVersionsCount: preservedImmutableVersions.length,
  });

  return receipt;
}
