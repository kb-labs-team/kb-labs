import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  AspectRatioSchema,
  ThemeModeSchema,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
} from '../../contracts/index.js';
import {
  VideoProductError,
  createProjectReel,
} from '../../core/index.js';
import type { projectCreateFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type ProjectCreateFlags = z.infer<typeof projectCreateFlags.schema>;

function parseCreateFlags(flags: ProjectCreateFlags) {
  const id = flags.id?.trim();
  const title = flags.title?.trim();
  if (!id || !title) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Both --id and --title are required to create a video reel.',
      'Run kb video project create --id <slug> --title "<Title>".',
      400,
    );
  }
  const defaultAspect =
    flags.aspect !== undefined ? AspectRatioSchema.parse(flags.aspect) : undefined;
  const theme =
    flags.theme !== undefined ? ThemeModeSchema.parse(flags.theme) : undefined;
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
  return {
    id,
    title,
    brief: flags.brief?.trim() || title,
    ...(defaultAspect ? { defaultAspect } : {}),
    ...(theme ? { theme } : {}),
    ...(fps ? { fps } : {}),
  };
}

export default defineCommand<unknown, CLIInput<ProjectCreateFlags>, unknown>({
  id: 'video:project:create',
  description: 'Create a declarative release video project with starter storyboard scenes',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ProjectCreateFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const createInput = parseCreateFlags(input.flags);
        const reel = await createProjectReel(scope, createInput);

        const timeline = computeTimeline(reel);
        const lint = inspectFrames(reel);
        const srt = generateSrt(reel);
        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          aspect: reel.defaultAspect,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Created video reel ${reel.id} (rev #${reel.revision}, ${reel.scenes.length} scenes)`,
          );
        }

        return {
          result: { reel, timeline, lint, srt },
          meta: { kbSurface },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'ZodError') {
          return formatVideoCliError(
            new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              error.message,
              'Check --aspect (16:9, 9:16, 1:1) and --theme (obsidian, paper).',
              400,
            ),
          );
        }
        return formatVideoCliError(error);
      }
    },
  },
});
