import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { BriefShowResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityBrief } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { BriefShowFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<BriefShowFlags>, BriefShowResponse>({
  id: 'quality:brief:show',
  description: 'Return pre-edit file budget headroom, hotspot guidance, and zone import rules',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<BriefShowFlags>,
    ): Promise<CommandResult<BriefShowResponse>> {
      try {
        const env = await createExecutionEnv(ctx);
        const paths = input.flags.paths
          ? input.flags.paths
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        const brief = await getQualityBrief(env, {
          paths,
          packageName: input.flags.package,
        });

        if (!input.flags.json) {
          ctx.ui.sideBox({
            title: 'Quality Agent Brief',
            summary: {
              Config: brief.configSection,
              Targets: String(brief.targets.length),
            },
            sections: brief.targets.map((t) => ({
              header: `${t.path} (${t.role}, ${t.zoneLabel})`,
              items: [
                `Lines: ${t.codeLines} (warn ${t.budgetWarn}, error ${t.budgetError}, headroom ${t.remainingToError})`,
                `Directive: ${t.directive}`,
                ...(t.allowedImports.length > 0 ? [`Allowed imports: ${t.allowedImports.join(', ')}`] : []),
                ...(t.forbiddenImports.length > 0 ? [`Forbidden imports: ${t.forbiddenImports.join(', ')}`] : []),
              ],
            })),
          });
        }

        return brief;
      } catch (err) {
        return toCliFailure(err, 'Pass valid `--paths <csv>` or `--package <name>`.');
      }
    },
  },
});
