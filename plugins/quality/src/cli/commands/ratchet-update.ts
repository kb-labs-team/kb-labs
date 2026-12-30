import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  QUALITY_CONFIG_SECTION,
  QUALITY_RBAC_PERMISSIONS,
  type RatchetMutationResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, mutateQualityRatchet } from '../../core/index.js';
import { createInvalidInputError, toCliFailure } from '../../utils/index.js';
import type { RatchetUpdateFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<RatchetUpdateFlags>, RatchetMutationResponse>({
  id: 'quality:ratchet:update',
  description: 'Freeze, tighten, or lock strict a scoped debt ceiling in project governance storage',
  handler: {
    async intent(_ctx: PluginCommandContextV3, input: CLIInput<RatchetUpdateFlags>) {
      const action = input.flags.action ?? input.flags.mode ?? 'tighten';
      const standardId = input.flags.standard ?? '(unspecified)';
      return {
        summary: `Update debt ceiling for "${standardId}" (${action})`,
        operations: [
          {
            type: 'update' as const,
            resource: QUALITY_CONFIG_SECTION,
            details: { action, standardId },
          },
        ],
      };
    },

    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RatchetUpdateFlags>,
    ): Promise<CommandResult<RatchetMutationResponse>> {
      try {
        ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);

        const action = input.flags.action ?? input.flags.mode;
        const standardId = input.flags.standard;
        if (!action || (action !== 'tighten' && action !== 'freeze' && action !== 'lock-strict')) {
          throw createInvalidInputError(
            'Flag `--action` is required and must be "tighten", "freeze", or "lock-strict".',
            'Run `kb quality ratchet update --action tighten --standard <id> --json`.',
          );
        }
        if (!standardId || !standardId.trim()) {
          throw createInvalidInputError(
            'Flag `--standard` is required.',
            'Run `kb quality ratchet update --action tighten --standard budgets:prod-file-error --json`.',
          );
        }

        if (action === 'freeze') {
          ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.MANAGE);
        }

        const env = await createExecutionEnv(ctx);
        const result = await mutateQualityRatchet(env, {
          action,
          standardId: standardId.trim(),
          reason: input.flags.reason,
        });

        if (!input.flags.json) {
          ctx.ui.success(
            `Updated debt ceiling for ${result.standardId}: ${result.previousCeiling ?? 'none'} -> ${result.newCeiling ?? 0}.`,
          );
        }

        return result;
      } catch (err) {
        return toCliFailure(err, 'Pass `--action tighten|freeze|lock-strict` and `--standard <id>`.');
      }
    },
  },
});
