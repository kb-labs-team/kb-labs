/**
 * `kb release train status` — read-only train status & 4-track summary.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  getReleaseTrainStatus,
  type TrainStatusOutput,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { formatTrainError } from './helpers.js';

export interface TrainStatusFlags {
  plan?: string;
  watch?: boolean;
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:status',
  description: 'Inspect read-only status and 4-track summary for a release train',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainStatusFlags>): Promise<CommandResult<TrainStatusOutput | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const positionalId = input.argv?.[0];
        const trainId = flags.plan ?? (typeof positionalId === 'string' ? positionalId : undefined);
        if (!trainId) {
          return {
            ok: false,
            error: {
              code: 'TRAIN_ID_REQUIRED',
              message: 'Specify a train ID via --plan <id> or positional argument.',
              hint: 'Pass --plan <trainId> or a positional train ID, then retry.',
            },
          };
        }

        const status = getReleaseTrainStatus(repoRoot, trainId);

        if (flags.json) {
          return status;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Status — ${status.trainId}`,
          sections: [
            {
              header: 'Summary',
              items: [
                `Channel: ${status.channel}`,
                `Version: ${status.version}`,
                `State: ${status.state}`,
                `Upgrade class: ${status.upgradeClass}`,
                `Breaking changes: ${status.breakingChangesCount}`,
                `Marketplace: ${status.marketplaceSummary.published} publish, ${status.marketplaceSummary.reused} reused`,
                `Rollback receipts: ${status.rollbackReceipts.length}`,
              ],
            },
            {
              header: 'Tracks',
              items: status.tracks.map((t) => `${t.track}: ${t.status} — ${t.summary}`),
            },
          ],
          status: status.state === 'failed' ? 'error' : 'success',
        });

        return status;
      } catch (err) {
        return { ok: false, error: formatTrainError(err) };
      }
    },
  },
});
