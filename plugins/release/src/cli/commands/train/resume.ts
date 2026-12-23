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
        const result = await resumeReleaseTrain({
          plan,
          checkpoint,
          approval,
          repoRoot,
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
