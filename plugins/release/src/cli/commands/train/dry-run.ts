/**
 * `kb release train dry-run` — rehearse all 4 tracks with zero mutations and zero credentials.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  ReleaseTrainError,
  dryRunReleaseTrain,
  loadTrainManifest,
  type TrainDryRunOutput,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { formatTrainError } from './helpers.js';

export interface TrainDryRunFlags {
  plan: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:dry-run',
  description: 'Rehearse all 4 release train tracks in non-mutating mode (zero credentials)',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainDryRunFlags>): Promise<CommandResult<TrainDryRunOutput | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const plan = loadTrainManifest(repoRoot, flags.plan);
        if (!plan) {
          throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${flags.plan}" not found.`);
        }

        const result = await dryRunReleaseTrain({
          plan,
          repoRoot,
          logger: ctx.platform?.logger,
        });

        if (flags.json) {
          return result;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Dry-Run — ${result.trainId}`,
          sections: [
            {
              header: 'Safety',
              items: [
                `Zero mutations: ${result.zeroMutations}`,
                `Credentials used: ${result.credentialsUsed}`,
                `Simulated actions: ${result.simulatedActions.length}`,
              ],
            },
            {
              header: 'Tracks',
              items: result.tracks.map((t) => `${t.track}: ${t.status} (${t.actions.length} action(s))`),
            },
          ],
          status: 'success',
        });

        return result;
      } catch (err) {
        return { ok: false, error: formatTrainError(err) };
      }
    },
  },
});
