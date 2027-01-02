import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import { computeTimeline, inspectFrames } from '../../contracts/index.js';
import { listProjectReels, listReelExports } from '../../core/index.js';
import type { projectListFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type ProjectListFlags = z.infer<typeof projectListFlags.schema>;

export default defineCommand<unknown, CLIInput<ProjectListFlags>, unknown>({
  id: 'video:project:list',
  description: 'List video reels in the active project',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ProjectListFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'access');
        const rawReels = await listProjectReels(scope);
        const reels = await Promise.all(
          rawReels.map(async (reel) => {
            const timeline = computeTimeline(reel);
            const lint = inspectFrames(reel);
            const exports = await listReelExports(scope, reel.id);
            const readyExports = exports.filter((e) => e.status === 'ready').length;
            return {
              ...reel,
              summary: {
                sceneCount: reel.scenes.length,
                totalDurationMs: timeline.totalDurationMs,
                lintErrors: lint.errorCount,
                lintWarnings: lint.warningCount,
                readyExports,
              },
            };
          }),
        );

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.info?.(`Found ${reels.length} video reel(s) in project ${scope.projectId}`);
        }
        return {
          reels,
          count: reels.length,
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
