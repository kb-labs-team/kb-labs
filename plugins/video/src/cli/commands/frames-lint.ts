import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import { computeTimeline, inspectFrames } from '../../contracts/index.js';
import { VideoProductError, getProjectReel } from '../../core/index.js';
import type { projectIdFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type ProjectIdFlags = z.infer<typeof projectIdFlags.schema>;

export default defineCommand<unknown, CLIInput<ProjectIdFlags>, unknown>({
  id: 'video:frames:lint',
  description: 'Run proactive visual & rhythmic QA checks across target aspect ratios',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ProjectIdFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'access');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> to run frame checks.',
            400,
          );
        }
        const revision =
          input.flags.revision !== undefined ? Number(input.flags.revision) : undefined;
        if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --revision must be a positive integer.',
            'Pass a valid revision number such as --revision 1.',
            400,
          );
        }

        const reel = await getProjectReel(scope, id, revision);
        const lint = inspectFrames(reel);
        const timeline = computeTimeline(reel);

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.info?.(
            `Frame lint for ${reel.id} (rev #${reel.revision}): ${lint.errorCount} error(s), ${lint.warningCount} warning(s) across ${lint.checkedFrames} frame(s)`,
          );
        }

        return {
          reelId: reel.id,
          revision: reel.revision,
          lint,
          timeline,
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
