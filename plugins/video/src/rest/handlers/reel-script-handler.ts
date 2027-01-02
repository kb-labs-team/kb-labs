import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { z } from 'zod';
import {
  ScriptBeatSchema,
  computeTimeline,
  generateSrt,
  inspectFrames,
} from '../../contracts/index.js';
import { VideoProductError, updateReelScript } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface UpdateScriptBody {
  script?: unknown;
  beats?: unknown;
  syncCaptions?: boolean;
  expectedRevision?: number;
}

const ScriptArraySchema = z.array(ScriptBeatSchema).min(1).max(60);

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, UpdateScriptBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/script',
      );
      const body = (input?.body ?? {}) as UpdateScriptBody;
      const rawBeats = body.script ?? body.beats;
      const parsed = ScriptArraySchema.safeParse(rawBeats);
      if (!parsed.success) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          parsed.error.message,
          'Provide "script" (or "beats") as a non-empty array of { id, sceneId, text } beats.',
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

      const reel = await updateReelScript(
        scope,
        id,
        parsed.data,
        body.syncCaptions ?? true,
        body.expectedRevision,
      );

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
