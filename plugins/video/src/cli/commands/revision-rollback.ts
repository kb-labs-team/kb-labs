import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
} from '../../contracts/index.js';
import { VideoProductError, rollbackProjectReel } from '../../core/index.js';
import type { rollbackFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type RollbackFlags = z.infer<typeof rollbackFlags.schema>;

export default defineCommand<unknown, CLIInput<RollbackFlags>, unknown>({
  id: 'video:revision:rollback',
  description: 'Restore a reel to an earlier immutable revision snapshot',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RollbackFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        const targetRevision = Number(
          input.flags.targetRevision ?? input.flags['target-revision'],
        );
        if (!id || !Number.isInteger(targetRevision) || targetRevision < 1) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flags --id and --target-revision (positive integer) are required.',
            'Pass --id <reel-slug> --target-revision <revision>.',
            400,
          );
        }

        const reel = await rollbackProjectReel(scope, id, targetRevision);
        const timeline = computeTimeline(reel);
        const lint = inspectFrames(reel);
        const srt = generateSrt(reel);
        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          prevRevision: reel.revision > 1 ? reel.revision - 1 : undefined,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Rolled back ${reel.id} to revision #${targetRevision} -> saved as rev #${reel.revision}`,
          );
        }

        return {
          result: {
            reel,
            timeline,
            lint,
            srt,
          },
          meta: { kbSurface },
        };
      } catch (error) {
        return formatVideoCliError(error);
      }
    },
  },
});
