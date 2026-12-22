/**
 * POST /trains/:id/dry-run — Rehearse all 4 tracks with zero mutations and zero credentials.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type { TrainDryRunResponse, TrainIdParams } from '../../contracts/index.js';
import {
  ReleaseTrainError,
  dryRunReleaseTrain,
  loadTrainManifest,
} from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, unknown, TrainIdParams>,
  ): Promise<TrainDryRunResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const trainId = input.params?.id;
      if (!trainId) {
        throw new ReleaseTrainError('TRAIN_ID_REQUIRED', 'Train ID parameter is required.');
      }
      const plan = loadTrainManifest(repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }

      return await dryRunReleaseTrain({
        plan,
        repoRoot,
        logger: ctx.platform?.logger,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
