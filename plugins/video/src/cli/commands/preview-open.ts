import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  AspectRatioSchema,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  inspectFrames,
} from '../../contracts/index.js';
import { VideoProductError, getProjectReel } from '../../core/index.js';
import type { previewOpenFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type PreviewOpenFlags = z.infer<typeof previewOpenFlags.schema>;

function resolvePreviewFocus(
  reel: Awaited<ReturnType<typeof getProjectReel>>,
  timeline: ReturnType<typeof computeTimeline>,
  flags: PreviewOpenFlags,
): { focusSceneId?: string; focusTimeMs?: number } {
  const focusSceneId = flags.scene?.trim() || undefined;
  let matchedSceneTiming = undefined;
  if (focusSceneId) {
    matchedSceneTiming = timeline.scenes.find((s) => s.sceneId === focusSceneId);
    if (!matchedSceneTiming) {
      throw new VideoProductError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Scene "${focusSceneId}" was not found on reel "${reel.id}".`,
        `Available scenes: ${reel.scenes.map((s) => s.id).join(', ')}.`,
        404,
      );
    }
  }
  const rawTimeMs = flags.timeMs ?? flags['time-ms'];
  const explicitTimeMs = rawTimeMs !== undefined ? Number(rawTimeMs) : undefined;
  if (explicitTimeMs !== undefined && (!Number.isFinite(explicitTimeMs) || explicitTimeMs < 0)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Flag --time-ms must be a non-negative number.',
      'Pass --time-ms 0 or a valid timestamp within the reel duration.',
      400,
    );
  }
  const focusTimeMs = explicitTimeMs ?? matchedSceneTiming?.startMs;
  return {
    ...(focusSceneId ? { focusSceneId } : {}),
    ...(focusTimeMs !== undefined ? { focusTimeMs } : {}),
  };
}

export default defineCommand<unknown, CLIInput<PreviewOpenFlags>, unknown>({
  id: 'video:preview:open',
  description: 'Open or update the interactive mini-video-player surface in Studio Agent Chat',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<PreviewOpenFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'access');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> to open the live video preview surface.',
            400,
          );
        }

        const reel = await getProjectReel(scope, id);
        const timeline = computeTimeline(reel);
        const lint = inspectFrames(reel);
        const focus = resolvePreviewFocus(reel, timeline, input.flags);
        const aspect =
          input.flags.aspect !== undefined
            ? AspectRatioSchema.parse(input.flags.aspect)
            : reel.defaultAspect;
        const placement = input.flags.placement ?? 'inline';

        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          ...focus,
          aspect,
          placement,
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.info?.(
            `Opened live preview surface for ${reel.id} (rev #${reel.revision}, aspect=${aspect}, placement=${placement})`,
          );
        }

        return {
          result: {
            reel,
            timeline,
            lint,
            surface: kbSurface,
          },
          meta: { kbSurface },
        };
      } catch (error) {
        if (error instanceof Error && error.name === 'ZodError') {
          return formatVideoCliError(
            new VideoProductError(
              'KB_RUNTIME_INPUT_INVALID',
              error.message,
              'Use --aspect 16:9, 9:16, or 1:1.',
              400,
            ),
          );
        }
        return formatVideoCliError(error);
      }
    },
  },
});
