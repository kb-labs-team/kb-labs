import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { z } from 'zod';
import {
  ThemeModeSchema,
  buildVideoSurfaceDescriptor,
  computeTimeline,
  generateSrt,
  inspectFrames,
} from '../../contracts/index.js';
import { VideoProductError, patchReelStoryboard } from '../../core/index.js';
import type { storyboardPatchFlags } from './flags.js';
import { formatVideoCliError, resolveCliVideoScope } from './project-get.js';

type StoryboardPatchFlags = z.infer<typeof storyboardPatchFlags.schema>;

function parseJsonOption(raw: string, flagName: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid JSON in ${flagName}.`,
      `Provide valid declarative scene JSON for ${flagName} (raw HTML is not allowed).`,
      400,
    );
  }
}

function parseUpsertSceneFlag(rawSceneJson: string | undefined): {
  upsertScene?: { scene: unknown; index?: number };
  focusSceneId?: string;
} {
  const trimmed = rawSceneJson?.trim();
  if (!trimmed) {
    return {};
  }
  const parsed = parseJsonOption(trimmed, '--scene-json');
  const isWrapper =
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    'scene' in parsed &&
    !('template' in parsed);

  if (isWrapper) {
    const wrapper = parsed as { scene: unknown; index?: unknown };
    const sceneObj = wrapper.scene;
    const focusSceneId =
      sceneObj && typeof sceneObj === 'object' && 'id' in sceneObj
        ? String((sceneObj as { id: unknown }).id)
        : undefined;
    return {
      upsertScene: {
        scene: sceneObj,
        ...(typeof wrapper.index === 'number' ? { index: wrapper.index } : {}),
      },
      ...(focusSceneId ? { focusSceneId } : {}),
    };
  }

  const focusSceneId =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'id' in parsed
      ? String((parsed as { id: unknown }).id)
      : undefined;
  return {
    upsertScene: { scene: parsed },
    ...(focusSceneId ? { focusSceneId } : {}),
  };
}

function parseReplaceScenesFlag(rawScenesJson: string | undefined): unknown[] | undefined {
  const trimmed = rawScenesJson?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = parseJsonOption(trimmed, '--scenes-json');
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Flag --scenes-json must be a non-empty JSON array of scenes.',
      'Pass an array of declarative SceneSpec objects.',
      400,
    );
  }
  return parsed;
}

function buildStoryboardCliPatch(flags: StoryboardPatchFlags) {
  const { upsertScene, focusSceneId } = parseUpsertSceneFlag(
    flags.sceneJson ?? flags['scene-json'],
  );
  const replaceScenes = parseReplaceScenesFlag(
    flags.scenesJson ?? flags['scenes-json'],
  );
  const removeSceneId =
    (flags.removeScene ?? flags['remove-scene'])?.trim() || undefined;
  const rawReorder = flags.reorderIds ?? flags['reorder-ids'];
  const reorderList = rawReorder
    ? rawReorder.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const reorderSceneIds = reorderList.length > 0 ? reorderList : undefined;
  const theme = flags.theme !== undefined ? ThemeModeSchema.parse(flags.theme) : undefined;
  const title = flags.title?.trim() || undefined;
  const brief = flags.brief?.trim() || undefined;

  const patch = {
    ...(replaceScenes ? { replaceScenes } : {}),
    ...(upsertScene ? { upsertScene } : {}),
    ...(removeSceneId ? { removeSceneId } : {}),
    ...(reorderSceneIds ? { reorderSceneIds } : {}),
    ...(theme ? { theme } : {}),
    ...(title ? { title } : {}),
    ...(brief ? { brief } : {}),
  };

  if (Object.keys(patch).length === 0) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Storyboard patch requires at least one modification flag.',
      'Provide --scene-json, --scenes-json, --remove-scene, --reorder-ids, --theme, --title, or --brief.',
      400,
    );
  }

  return { patch, focusSceneId };
}

export default defineCommand<unknown, CLIInput<StoryboardPatchFlags>, unknown>({
  id: 'video:storyboard:patch',
  description: 'Upsert, replace, remove, or reorder storyboard scenes and run frame checks',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<StoryboardPatchFlags>,
    ): Promise<CommandResult> {
      try {
        const scope = await resolveCliVideoScope(ctx, 'write');
        const id = input.flags.id?.trim();
        if (!id) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Flag --id is required.',
            'Pass --id <reel-slug> when patching a storyboard.',
            400,
          );
        }

        const { patch, focusSceneId } = buildStoryboardCliPatch(input.flags);
        const rawExpectedRev =
          input.flags.expectedRevision ?? input.flags['expected-revision'];
        const expectedRevision =
          rawExpectedRev !== undefined ? Number(rawExpectedRev) : undefined;

        const reel = await patchReelStoryboard(scope, id, patch, expectedRevision);
        const timeline = computeTimeline(reel);
        const lint = inspectFrames(reel);
        const srt = generateSrt(reel);
        const kbSurface = buildVideoSurfaceDescriptor(reel, {
          prevRevision: reel.revision > 1 ? reel.revision - 1 : undefined,
          ...(focusSceneId ? { focusSceneId } : {}),
        });

        if (!input.flags.json && ctx.host === 'cli') {
          ctx.ui?.success?.(
            `Patched storyboard for ${reel.id} -> rev #${reel.revision} (${reel.scenes.length} scenes, ${lint.errorCount} errors, ${lint.warningCount} warnings)`,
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
              'Verify storyboard patch flags against kb.video-project/1.',
              400,
            ),
          );
        }
        return formatVideoCliError(error);
      }
    },
  },
});
