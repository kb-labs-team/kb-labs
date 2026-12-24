/**
 * `kb release train run` — execute an approved release train.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  ReleaseTrainError,
  loadTrainManifest,
  runReleaseTrain,
  type TrainRunOutput,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { emitReleaseActivity, RELEASE_ACTIVITY_EVENTS } from '../../../infra/activity.js';
import { formatTrainError, loadApprovalInput } from './helpers.js';

export interface TrainRunFlags {
  plan: string;
  approval?: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:run',
  description: 'Execute an approved release train (requires approval bound to planSha256)',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainRunFlags>): Promise<CommandResult<TrainRunOutput | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const plan = loadTrainManifest(repoRoot, flags.plan);
        if (!plan) {
          throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${flags.plan}" not found.`);
        }
        const approval = loadApprovalInput(flags.approval);
        const result = await runReleaseTrain({
          plan,
          approval,
          repoRoot,
          logger: ctx.platform?.logger,
        });

        if (result.state === 'promoted') {
          await emitReleaseActivity(
            RELEASE_ACTIVITY_EVENTS.PROMOTED,
            `Promoted release train ${result.trainId} (${plan.channel})`,
            {
              logger: ctx.platform?.logger,
              references: [
                { kind: 'release-train', id: result.trainId, label: result.trainId },
                { kind: 'version', id: plan.version, label: plan.version },
              ],
            },
          );
        }

        if (flags.json) {
          return result;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Run — ${result.trainId}`,
          sections: [
            {
              items: [
                `State: ${result.state}`,
                `Plan SHA-256: ${result.planSha256}`,
                ...(result.error ? [`Error: ${result.error}`] : []),
              ],
            },
            {
              header: 'Tracks',
              items: result.tracks.map((t) => `${t.track}: ${t.status}${t.error ? ` (${t.error})` : ''}`),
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
