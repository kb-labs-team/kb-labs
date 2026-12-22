/**
 * POST /trains/:id/rollback — Restore previous channel pointers and record rollback receipt.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type {
  TrainIdParams,
  TrainRollbackRequest,
  TrainRollbackResponse,
} from '../../contracts/index.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  loadTrainManifest,
  rollbackReleaseTrain,
} from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, TrainRollbackRequest, TrainIdParams>,
  ): Promise<TrainRollbackResponse> {
    try {
      assertNoCredentialFields(input.body);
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

      return await rollbackReleaseTrain({
        plan,
        approval: input.body?.approval,
        reason: input.body?.reason ?? 'Rollback requested via REST API',
        requestedBy: input.body?.requestedBy ?? input.body?.approval?.approvedBy ?? 'operator',
        repoRoot,
        logger: ctx.platform?.logger,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
