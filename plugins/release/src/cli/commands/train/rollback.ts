/**
 * `kb release train rollback` — record a rollback receipt restoring previous
 * pointers without mutating published immutable versions.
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
  rollbackReleaseTrain,
  type ReleaseTrainRollbackReceipt,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { emitReleaseActivity, RELEASE_ACTIVITY_EVENTS } from '../../../infra/activity.js';
import { formatTrainError, loadApprovalInput } from './helpers.js';

export interface TrainRollbackFlags {
  plan: string;
  approval?: string;
  reason?: string;
  'requested-by'?: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:rollback',
  description: 'Restore previous channel pointers and record an immutable rollback receipt',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainRollbackFlags>): Promise<CommandResult<ReleaseTrainRollbackReceipt | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const plan = loadTrainManifest(repoRoot, flags.plan);
        if (!plan) {
          throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${flags.plan}" not found.`);
        }
        const approval = loadApprovalInput(flags.approval);
        const receipt = await rollbackReleaseTrain({
          plan,
          approval,
          reason: flags.reason ?? 'Operator rollback requested via CLI',
          requestedBy: flags['requested-by'] ?? approval?.approvedBy ?? 'operator',
          repoRoot,
          logger: ctx.platform?.logger,
        });

        await emitReleaseActivity(
          RELEASE_ACTIVITY_EVENTS.ROLLED_BACK,
          `Rolled back release train ${receipt.trainId} (receipt ${receipt.receiptId})`,
          {
            logger: ctx.platform?.logger,
            references: [
              { kind: 'release-train', id: receipt.trainId, label: receipt.trainId },
              { kind: 'rollback-receipt', id: receipt.receiptId, label: receipt.receiptId },
            ],
          },
        );

        if (flags.json) {
          return receipt;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Rollback — ${receipt.trainId}`,
          sections: [
            {
              items: [
                `Receipt ID: ${receipt.receiptId}`,
                `Restored pointers: ${Object.keys(receipt.restoredPointers).length}`,
                `Preserved immutable versions: ${receipt.preservedImmutableVersions.length}`,
              ],
            },
          ],
          status: 'success',
        });

        return receipt;
      } catch (err) {
        return { ok: false, error: formatTrainError(err) };
      }
    },
  },
});
