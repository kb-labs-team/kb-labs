/**
 * POST /trains/:id/resume — Idempotently resume a train from checkpoint.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import type { TrainIdParams, TrainRunRequest, TrainRunResponse } from '../../contracts/index.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  createGitHubActionsTrackExecutors,
  getTrainDispatchRepo,
  hasTrainDispatchRecords,
  loadTrainCheckpoint,
  loadTrainManifest,
  resumeReleaseTrain,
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
      const checkpoint = loadTrainCheckpoint(repoRoot, trainId);
      if (!checkpoint) {
        throw new ReleaseTrainError(
          'TRAIN_CHECKPOINT_NOT_FOUND',
          `No execution checkpoint found for release train "${trainId}".`,
        );
      }

      const requestedExecutor = input.body?.executor;
      const isSimulation = requestedExecutor === 'stub';
      const isGitHubBacked = plan.state === 'running' || hasTrainDispatchRecords(repoRoot, plan.trainId);
      const useGitHubExecutor = requestedExecutor === 'github'
        || (!requestedExecutor && (process.env['KB_RELEASE_EXECUTOR'] === 'github' || isGitHubBacked));
      const resolvedRepo = useGitHubExecutor
        ? (getTrainDispatchRepo(repoRoot, plan.trainId) ?? undefined)
        : undefined;
      const executors = useGitHubExecutor
        ? createGitHubActionsTrackExecutors({ store: { repoRoot }, repo: resolvedRepo })
        : undefined;

      if (isSimulation) {
        const simExecutor = async (trackCtx: { plan: typeof plan }) => ({
          status: 'simulated' as const,
          actions: [`[SIMULATION] Would resume track for ${trackCtx.plan.trainId} (zero checkpoint mutation)`],
        });
        return await resumeReleaseTrain({
          plan,
          checkpoint,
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

      return await resumeReleaseTrain({
        plan,
        checkpoint,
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
