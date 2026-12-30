import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { QualityDebtListResponse } from '../../contracts/index.js';
import { createExecutionEnv, listQualityDebt } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { DebtListFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<DebtListFlags>, QualityDebtListResponse>({
  id: 'quality:debt:list',
  description: 'List prioritized hotspots, active debt-ceiling targets, and unused code items',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<DebtListFlags>,
    ): Promise<CommandResult<QualityDebtListResponse>> {
      try {
        const env = await createExecutionEnv(ctx);
        const result = await listQualityDebt(env, {
          kind: input.flags.kind,
          zone: input.flags.zone,
          limit: input.flags.limit,
        });

        if (!input.flags.json) {
          ctx.ui.sideBox({
            title: `Quality Debt Queue (${result.kind})`,
            summary: {
              Total: String(result.totalCount),
              Showing: String(result.items.length),
            },
            sections: [
              {
                header: 'Prioritized Items',
                items:
                  result.items.length > 0
                    ? result.items.map((item) => `#${item.rank} [${item.category}] ${item.path} — ${item.summary}`)
                    : ['No active debt items matching the selected filter.'],
              },
            ],
          });
        }

        return result;
      } catch (err) {
        return toCliFailure(err, 'Pass `--kind all|hotspots|ratchets|dead-code`.');
      }
    },
  },
});
