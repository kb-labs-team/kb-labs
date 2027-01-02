import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { AspectRatioSchema, generateSrt, type AspectRatio } from '../../contracts/index.js';
import { VideoProductError, getProjectReel, startReelExport } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface StartExportBody {
  aspect?: AspectRatio;
  fps?: number;
  scale?: number;
  wait?: boolean;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, StartExportBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/exports',
      );
      const body = (input?.body ?? {}) as StartExportBody;

      const aspect =
        body.aspect !== undefined ? AspectRatioSchema.parse(body.aspect) : undefined;
      if (body.fps !== undefined && body.fps !== 30 && body.fps !== 60) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "fps" must be 30 or 60.',
          'Set fps to 30 or 60.',
          400,
        );
      }
      if (body.scale !== undefined && body.scale !== 0.5 && body.scale !== 1) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "scale" must be 0.5 or 1.',
          'Set scale to 0.5 (draft) or 1 (full resolution).',
          400,
        );
      }

      const reel = await getProjectReel(scope, id);
      const exportRecord = await startReelExport(scope, reel.id, {
        ...(aspect ? { aspect } : {}),
        ...(body.fps ? { fps: body.fps } : {}),
        ...(body.scale ? { scale: body.scale } : {}),
        ...(body.wait !== undefined ? { wait: Boolean(body.wait) } : {}),
      });

      return {
        export: exportRecord,
        srt: generateSrt(reel),
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
