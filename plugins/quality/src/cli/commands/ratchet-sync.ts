import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  QUALITY_CONFIG_SECTION,
  QUALITY_RBAC_PERMISSIONS,
  type SyncRatchetExceptionsResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, syncRatchetExceptionDecisions } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { RatchetSyncFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<RatchetSyncFlags>, SyncRatchetExceptionsResponse>({
  id: 'quality:ratchet:sync',
  description: 'Reconcile answered operator decisions from Studio Activity Inbox into project debt ceilings',
  handler: {
    async intent(_ctx: PluginCommandContextV3, input: CLIInput<RatchetSyncFlags>) {
      return {
        summary: 'Reconcile Activity Inbox debt-ceiling decisions',
        operations: [
          {
            type: 'update' as const,
            resource: QUALITY_CONFIG_SECTION,
            ...(input.flags['request-id']
              ? { details: { interactionId: input.flags['request-id'] } }
              : {}),
          },
        ],
      };
    },

    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RatchetSyncFlags>,
    ): Promise<CommandResult<SyncRatchetExceptionsResponse>> {
      try {
        ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
        const env = await createExecutionEnv(ctx);
        const result = await syncRatchetExceptionDecisions(env, {
          ...(input.flags['request-id'] ? { interactionId: input.flags['request-id'] } : {}),
        });

        if (!input.flags.json) {
          ctx.ui.success(
            `Reconciled ${result.processedCount} Activity decision(s): ${result.approvedCount} approved, ${result.rejectedCount} rejected (${result.pendingCount} pending).`,
          );
        }

        return result;
      } catch (err) {
        return toCliFailure(err, 'Run `kb quality ratchet sync --json` to reconcile operator decisions.');
      }
    },
  },
});
