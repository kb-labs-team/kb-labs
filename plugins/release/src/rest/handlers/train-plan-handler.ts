/**
 * POST /trains/plan — Build a sealed 4-track `kb.release-train/1` plan.
 */

import { execFileSync } from 'node:child_process';
import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type { TrainPlanRequest, TrainPlanResponse } from '../../contracts/index.js';
import { planReleaseTrain, assertNoCredentialFields } from '../../core/train/index.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, TrainPlanRequest>): Promise<TrainPlanResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const body = input.body;
      if (!body) {
        throw new Error('Request body is required for POST /trains/plan');
      }

      const commit =
        body.commit ??
        execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf-8' }).trim();

      return planReleaseTrain({
        channel: body.channel,
        version: body.version,
        sdkVersion: body.sdkVersion,
        commit,
        previousTrainId: body.previousTrainId,
        previousCommit: body.previousCommit,
        buildNumber: body.buildNumber,
        images: body.images,
        nativeAssets: body.nativeAssets,
        marketplace: body.marketplace,
        previousPointers: body.previousPointers,
        breakingChanges: body.breakingChanges,
        repoRoot,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
