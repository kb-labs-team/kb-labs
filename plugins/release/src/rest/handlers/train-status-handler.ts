/**
 * GET /trains/:id — Read-only release train status & 4-track summary.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type { TrainIdParams, TrainStatusResponse } from '../../contracts/index.js';
import { ReleaseTrainError, getReleaseTrainStatus } from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, unknown, TrainIdParams>,
  ): Promise<TrainStatusResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const trainId = input.params?.id;
      if (!trainId) {
        throw new ReleaseTrainError('TRAIN_ID_REQUIRED', 'Train ID parameter is required.');
      }
      return getReleaseTrainStatus(repoRoot, trainId);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
