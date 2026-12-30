import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { OverviewResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityOverview } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { OverviewShowFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<OverviewShowFlags>, OverviewResponse>({
  id: 'quality:overview:show',
  description: 'Show deterministic polyglot codebase anatomy, growth trends, hotspot summary, and debt-ceiling burn-down',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<OverviewShowFlags>,
    ): Promise<CommandResult<OverviewResponse>> {
      try {
        const env = await createExecutionEnv(ctx);
        const overview = await getQualityOverview(env, input.flags.window);

        if (!input.flags.json) {
          ctx.ui.sideBox({
            title: `Quality Overview (${overview.meta.window})`,
            summary: {
              Verdict: `${overview.verdict.tone.toUpperCase()} (${overview.verdict.standardsMet}/${overview.verdict.activeStandardsTotal} met, ${overview.verdict.standardsBreached} breached)`,
              'Production code': `${overview.metrics.prodLines} lines (${overview.metrics.prodFiles} files)`,
              'Test-to-prod ratio': `${overview.metrics.testToProdRatio}x (${overview.metrics.testLines} test lines)`,
              'Files over budget': String(overview.metrics.filesOverBudget),
              'Debt under ceiling': `${overview.metrics.debtRemaining} remaining (${overview.metrics.activeCeilingsCount} active ceilings)`,
            },
          });
        }

        return overview;
      } catch (err) {
        return toCliFailure(err, 'Pass `--window 7d`, `--window 30d`, or `--window 90d`.');
      }
    },
  },
});
