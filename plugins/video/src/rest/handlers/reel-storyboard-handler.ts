import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  ThemeModeSchema,
  computeTimeline,
  generateSrt,
  inspectFrames,
  type ThemeMode,
} from '../../contracts/index.js';
import { VideoProductError, patchReelStoryboard } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface PatchStoryboardBody {
  replaceScenes?: unknown[];
  upsertScene?: unknown;
  scene?: unknown;
  index?: number;
  removeSceneId?: string;
  reorderSceneIds?: string[];
  theme?: ThemeMode;
  title?: string;
  brief?: string;
  expectedRevision?: number;
}

function normalizeUpsertPayload(
  rawUpsert: unknown,
  fallbackIndex?: number,
): { scene: unknown; index?: number } | undefined {
  if (rawUpsert === undefined) {
    return undefined;
  }
  const isWrapper =
    rawUpsert !== null &&
    typeof rawUpsert === 'object' &&
    !Array.isArray(rawUpsert) &&
    'scene' in rawUpsert &&
    !('template' in rawUpsert);

  if (isWrapper) {
    const wrapper = rawUpsert as { scene: unknown; index?: unknown };
    return {
      scene: wrapper.scene,
      ...(typeof wrapper.index === 'number' ? { index: wrapper.index } : {}),
    };
  }
  return {
    scene: rawUpsert,
    ...(typeof fallbackIndex === 'number' ? { index: fallbackIndex } : {}),
  };
}

function nonEmptyTrimmed(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function parseStoryboardRestPatch(body: PatchStoryboardBody) {
  if (body.replaceScenes !== undefined && (!Array.isArray(body.replaceScenes) || body.replaceScenes.length === 0)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Field "replaceScenes" must be a non-empty array of declarative scenes.',
      'Provide valid SceneSpec items; raw HTML is forbidden.',
      400,
    );
  }
  const upsertScene = normalizeUpsertPayload(body.upsertScene ?? body.scene, body.index);
  const removeSceneId = nonEmptyTrimmed(body.removeSceneId);
  const reorderList = Array.isArray(body.reorderSceneIds)
    ? body.reorderSceneIds.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const reorderSceneIds = reorderList.length > 0 ? reorderList : undefined;
  const theme = body.theme !== undefined ? ThemeModeSchema.parse(body.theme) : undefined;
  const title = nonEmptyTrimmed(body.title);
  const brief = nonEmptyTrimmed(body.brief);

  const patch = {
    ...(body.replaceScenes ? { replaceScenes: body.replaceScenes } : {}),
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
      'Storyboard patch body must include at least one modification field.',
      'Pass replaceScenes, upsertScene, removeSceneId, reorderSceneIds, theme, title, or brief.',
      400,
    );
  }
  if (
    body.expectedRevision !== undefined &&
    (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1)
  ) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Field "expectedRevision" must be a positive integer.',
      'Pass the current reel revision number or omit expectedRevision.',
      400,
    );
  }

  return patch;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, PatchStoryboardBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/storyboard',
      );
      const body = (input?.body ?? {}) as PatchStoryboardBody;
      const patch = parseStoryboardRestPatch(body);

      const reel = await patchReelStoryboard(scope, id, patch, body.expectedRevision);
      return {
        reel,
        timeline: computeTimeline(reel),
        lint: inspectFrames(reel),
        srt: generateSrt(reel),
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
