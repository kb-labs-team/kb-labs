import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import { AspectRatioSchema, generateSrt } from '../../contracts/index.js';
import { VideoProductError, getProjectReel, startReelExport } from '../../core/index.js';
import type { renderStartFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type RenderStartFlags = z.infer<typeof renderStartFlags.schema>;

function parseRenderOptions(flags: RenderStartFlags) {
  const aspect = flags.aspect !== undefined ? AspectRatioSchema.parse(flags.aspect) : undefined;
  const rawFps = flags.fps !== undefined ? Number(flags.fps) : undefined;
  let fps: 30 | 60 | undefined;
  if (rawFps !== undefined) {
    if (rawFps !== 30 && rawFps !== 60) {
      throw new VideoProductError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid --fps "${String(flags.fps)}".`,
        'Use --fps 30 or --fps 60.',
        400,
      );
    }
    fps = rawFps;
  }
  const rawScale = flags.scale !== undefined ? Number(flags.scale) : undefined;
  let scale: 0.5 | 1 | undefined;
  if (rawScale !== undefined) {
    if (rawScale !== 0.5 && rawScale !== 1) {
      throw new VideoProductError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid --scale "${String(flags.scale)}".`,
        'Use --scale 0.5 or --scale 1.',
        400,
      );
    }
    scale = rawScale;
  }
  return {
    ...(aspect ? { aspect } : {}),
    ...(fps ? { fps } : {}),
    ...(scale ? { scale } : {}),
    ...(flags.wait !== undefined ? { wait: Boolean(flags.wait) } : {}),
  };
}

export default defineCommand<unknown, CLIInput<RenderStartFlags>, unknown>({
  id: 'video:render:start',
  description: 'Start a segment-cached MP4 + SRT export job via agent-reel',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<RenderStartFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> to start an MP4 export.',
            400,
          );
        }

        const renderOptions = parseRenderOptions(input.flags);
        const reel = await getProjectReel(scope, id);
        const exportRecord = await startReelExport(scope, id, renderOptions);

        if (!input.flags.json) {
          ctx.ui?.success?.(
            `Export ${exportRecord.id} (${exportRecord.status}) for ${reel.id} — cached segments: ${exportRecord.cachedSegments}/${exportRecord.totalSegments}`,
          );
        }

        return {
          export: exportRecord,
          srt: generateSrt(reel),
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'ZodError') {
          return formatVideoCliError(
            new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              error.message,
              'Check --aspect (16:9, 9:16, 1:1), --fps (30, 60), and --scale (0.5, 1).',
              400,
            ),
          );
        }
        return formatVideoCliError(error);
      }
    },
  },
});
