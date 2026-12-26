/**
 * POST /trains/:id/run — Execute an approved release train.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type { TrainIdParams, TrainRunRequest, TrainRunResponse } from '../../contracts/index.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  createGitHubActionsTrackExecutors,
  loadTrainManifest,
  runReleaseTrain,
} from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, TrainRunRequest, TrainIdParams>,
  ): Promise<TrainRunResponse> {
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

      const requestedExecutor = input.body?.executor;
      const isSimulation = requestedExecutor === 'stub';
      const useGitHubExecutor = requestedExecutor === 'github'
        || (!requestedExecutor && process.env['KB_RELEASE_EXECUTOR'] === 'github');
      const executors = useGitHubExecutor
        ? createGitHubActionsTrackExecutors({ store: { repoRoot } })
        : undefined;

      if (isSimulation) {
        const simExecutor = async (trackCtx: { plan: typeof plan }) => ({
          status: 'simulated' as const,
          actions: [`[SIMULATION] Would execute track for ${trackCtx.plan.trainId} (zero checkpoint mutation)`],
        });
        return await runReleaseTrain({
          plan,
          approval: input.body?.approval,
          executors: {
            marketplace: simExecutor,
            images: simExecutor,
            native: simExecutor,
            platform: simExecutor,
          },
          repoRoot: undefined,
          logger: ctx.platform?.logger,
        });
      }

      return await runReleaseTrain({
        plan,
        approval: input.body?.approval,
        executors,
        repoRoot,
        logger: ctx.platform?.logger,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
