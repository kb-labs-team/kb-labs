import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type CreateRatchetExceptionResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, requestRatchetException } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { RatchetRequestFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<RatchetRequestFlags>, CreateRatchetExceptionResponse>({
  id: 'quality:ratchet:request',
  description: 'Open an operator-only debt-ceiling exception request in Studio Activity Inbox',
  handler: {
    async intent(_ctx: PluginCommandContextV3, input: CLIInput<RatchetRequestFlags>) {
      const standardId = input.flags.standard ?? '(unspecified)';
      return {
        summary: `Request operator debt-ceiling decision for "${standardId}" via Studio Activity Inbox`,
        operations: [
          {
            type: 'create' as const,
            resource: 'activity.interaction',
            details: { standardId },
          },
        ],
      };
    },

    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RatchetRequestFlags>,
    ): Promise<CommandResult<CreateRatchetExceptionResponse>> {
      try {
        ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
        const env = await createExecutionEnv(ctx);
        const result = await requestRatchetException(env, {
          standardId: input.flags.standard ?? '',
          reason: input.flags.reason ?? '',
        });

        if (!input.flags.json) {
          ctx.ui.success(
            `Opened debt-ceiling exception request ${result.interactionId} for ${result.standardId} (proposed ceiling ${result.proposedCeiling}) in Studio Activity Inbox.`,
          );
        }

        return result;
      } catch (err) {
        return toCliFailure(
          err,
          'Pass `--standard <id>` and `--reason "<engineering justification>"`.',
        );
      }
    },
  },
});
