/**
 * Read-only Release Train status and four-track summary.
 */

import type {
  ReleaseTrainCheckpoint,
  ReleaseTrainManifest,
  ReleaseTrainRollbackReceipt,
  TrainStatusOutput,
  TrainTrackKind,
  TrainTrackStatus,
} from '../../contracts/schema/train.schema.js';
import {
  loadRollbackReceipts,
  loadTrainCheckpoint,
  loadTrainManifest,
} from './store.js';
import { ReleaseTrainError, TRAIN_EXECUTION_ORDER } from './types.js';

export function buildTrainStatus(
  manifest: ReleaseTrainManifest,
  checkpoint: ReleaseTrainCheckpoint | null = null,
  rollbackReceipts: ReleaseTrainRollbackReceipt[] = [],
): TrainStatusOutput {
  const trackSummary = (track: TrainTrackKind): string => {
    switch (track) {
      case 'platform':
        return `candidate ${manifest.platform.candidateId} (${manifest.platform.distTag}@${manifest.platform.version})`;
      case 'images':
        return `${manifest.images.count} images (${manifest.images.tags.join(', ')})`;
      case 'native':
        return `${manifest.native.assets.length} macOS asset(s) (prerelease=${manifest.native.prerelease})`;
      case 'marketplace':
        return `${manifest.marketplace.published.length} publish, ${manifest.marketplace.reused.length} reused`;
    }
  };

  const tracks = TRAIN_EXECUTION_ORDER.map((track) => {
    const executed = checkpoint?.trackResults[track];
    const status: TrainTrackStatus = executed?.status ?? 'pending';
    return {
      track,
      status,
      summary: trackSummary(track),
      ...(executed?.digest ? { digest: executed.digest } : {}),
      ...(executed?.error ? { error: executed.error } : {}),
    };
  });

  return {
    trainId: manifest.trainId,
    planSha256: manifest.planSha256,
    channel: manifest.channel,
    version: manifest.version,
    commit: manifest.commit,
    state: manifest.state,
    upgradeClass: manifest.compatibilityMatrix.upgradeClass,
    tracks,
    breakingChangesCount: manifest.breakingChanges.filter((entry) => entry.breaking).length,
    marketplaceSummary: {
      published: manifest.marketplace.published.length,
      reused: manifest.marketplace.reused.length,
    },
    rollbackReceipts,
    updatedAt: manifest.updatedAt,
  };
}

export function getReleaseTrainStatus(repoRoot: string, trainId: string): TrainStatusOutput {
  const manifest = loadTrainManifest(repoRoot, trainId);
  if (!manifest) {
    throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
  }
  const checkpoint = loadTrainCheckpoint(repoRoot, trainId);
  const rollbackReceipts = loadRollbackReceipts(repoRoot, trainId);
  return buildTrainStatus(manifest, checkpoint, rollbackReceipts);
}
