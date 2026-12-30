import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { QAPluginConfig } from '../../contracts/index.js';
import {
  aggregateQARuns,
  buildQAAgentBrief,
  getOrBuildQAIndexSnapshot,
  resolveScopeContext,
} from '../../core/index.js';
import type { QaBriefShowFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<QaBriefShowFlags>, unknown>({
  id: 'qa:brief:show',
  description: 'Inspect governing product cases, profile obligations, claim trust, and unmapped surfaces before editing',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaBriefShowFlags>): Promise<CommandResult> {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { projectId } = resolveScopeContext(ctx);
      const { stepStatusesByProfile } = await aggregateQARuns({
        cwd,
        projectId,
        db: ctx.platform?.documentDatabase,
        historyMaxEntries: runtimeConfig?.historyMaxEntries,
      });

      const snapshot = await getOrBuildQAIndexSnapshot({
        cwd,
        runtimeConfig,
        cache: ctx.platform?.cache,
        stepStatusesByProfile,
      });

      const brief = buildQAAgentBrief(snapshot, {
        paths: input.flags.paths ? [input.flags.paths] : undefined,
        caseId: input.flags.case,
        module: input.flags.module,
      });

      if (!input.flags.json) {
        ctx.ui?.success?.(
          `QA brief: ${brief.cases.length} case(s), ${brief.unmappedSurfaces.length} unmapped surface(s)`,
          {
            sections: [
              {
                header: 'Cases',
                items:
                  brief.cases.length > 0
                    ? brief.cases.map(
                        (c) => `${c.id} [${c.verification}] ${c.title} (${c.steps.length} steps)`,
                      )
                    : ['No matching product cases in scope.'],
              },
              ...(brief.unmappedSurfaces.length > 0
                ? [
                    {
                      header: 'Unmapped surfaces',
                      items: brief.unmappedSurfaces.map((s) => `${s.id} (${s.sourcePath})`),
                    },
                  ]
                : []),
            ],
          },
        );
      }

      return brief;
    },
  },
});
