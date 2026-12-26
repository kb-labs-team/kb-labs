/**
 * `kb release train resume run` — idempotently resume a train from its checkpoint.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  ReleaseTrainError,
  createGitHubActionsTrackExecutors,
  getTrainDispatchRepo,
  hasTrainDispatchRecords,
  loadTrainCheckpoint,
  loadTrainManifest,
  resumeReleaseTrain,
  type TrainRunOutput,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { formatTrainError, loadApprovalInput } from './helpers.js';

export interface TrainResumeFlags {
  plan: string;
  approval?: string;
  executor?: 'github' | 'stub';
  repo?: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:resume',
  description: 'Idempotently resume a release train from its last completed track checkpoint',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainResumeFlags>): Promise<CommandResult<TrainRunOutput | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const plan = loadTrainManifest(repoRoot, flags.plan);
        if (!plan) {
          throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${flags.plan}" not found.`);
        }
        const checkpoint = loadTrainCheckpoint(repoRoot, flags.plan);
        if (!checkpoint) {
          throw new ReleaseTrainError(
            'TRAIN_CHECKPOINT_NOT_FOUND',
            `No execution checkpoint found for release train "${flags.plan}".`,
          );
        }
        const approval = loadApprovalInput(flags.approval);
        const isSimulation = flags.executor === 'stub';
        const isGitHubBacked = plan.state === 'running' || hasTrainDispatchRecords(repoRoot, plan.trainId);
        const useGitHub = flags.executor === 'github'
          || (!flags.executor && (process.env['KB_RELEASE_EXECUTOR'] === 'github' || isGitHubBacked));
        const simExecutor = async (trackCtx: { plan: typeof plan }) => ({
          status: 'simulated' as const,
          actions: [`[SIMULATION] Would resume track for ${trackCtx.plan.trainId} (zero checkpoint mutation)`],
        });
        const resolvedRepo = flags.repo ?? getTrainDispatchRepo(repoRoot, plan.trainId) ?? undefined;
        const executors = useGitHub
          ? createGitHubActionsTrackExecutors({ store: { repoRoot }, repo: resolvedRepo })
          : isSimulation
            ? { marketplace: simExecutor, images: simExecutor, native: simExecutor, platform: simExecutor }
            : undefined;
        const result = await resumeReleaseTrain({
          plan,
          checkpoint,
          approval,
          executors,
          repoRoot: isSimulation ? undefined : repoRoot,
          logger: ctx.platform?.logger,
        });

        if (flags.json) {
          return result;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Resume — ${result.trainId}`,
          sections: [
            {
              items: [
                `State: ${result.state}`,
                `Skipped tracks: ${result.skippedTracks.join(', ') || 'none'}`,
                ...(result.error ? [`Error: ${result.error}`] : []),
              ],
            },
          ],
          status: result.state === 'promoted' ? 'success' : 'error',
        });

        return result;
      } catch (err) {
        return { ok: false, error: formatTrainError(err) };
      }
    },
  },
});
