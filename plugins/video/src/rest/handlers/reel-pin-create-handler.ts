import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  AspectRatioSchema,
  NormalizedRectSchema,
  type AspectRatio,
  type NormalizedRect,
} from '../../contracts/index.js';
import { VideoProductError, createReelPin } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface CreatePinBody {
  timeMs?: number;
  rangeEndMs?: number;
  aspect?: AspectRatio;
  rect?: NormalizedRect;
  note?: string;
  revision?: number;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, CreatePinBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/pins',
      );
      const body = (input?.body ?? {}) as CreatePinBody;

      if (typeof body.timeMs !== 'number' || !Number.isFinite(body.timeMs) || body.timeMs < 0) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "timeMs" must be a non-negative number.',
          'Provide timeMs >= 0 and normalized rect { x, y, w, h }.',
          400,
        );
      }
      if (
        body.rangeEndMs !== undefined &&
        (typeof body.rangeEndMs !== 'number' || !Number.isFinite(body.rangeEndMs) || body.rangeEndMs < body.timeMs)
      ) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "rangeEndMs" must be >= timeMs.',
          'Set rangeEndMs >= timeMs or omit rangeEndMs for a single-frame pin.',
          400,
        );
      }

      const rectRes = NormalizedRectSchema.safeParse(body.rect);
      if (!rectRes.success) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          rectRes.error.message,
          'Provide rect as normalized stage coordinates { x, y, w, h } in [0, 1].',
          400,
        );
      }

      const aspect =
        body.aspect !== undefined ? AspectRatioSchema.parse(body.aspect) : undefined;
      if (
        body.revision !== undefined &&
        (!Number.isInteger(body.revision) || body.revision < 1)
      ) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "revision" must be a positive integer.',
          'Provide a valid reel revision number or omit revision.',
          400,
        );
      }

      return await createReelPin(scope, id, {
        timeMs: body.timeMs,
        ...(body.rangeEndMs !== undefined ? { rangeEndMs: body.rangeEndMs } : {}),
        ...(aspect ? { aspect } : {}),
        rect: rectRes.data,
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
        ...(body.revision !== undefined ? { revision: body.revision } : {}),
      });
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
