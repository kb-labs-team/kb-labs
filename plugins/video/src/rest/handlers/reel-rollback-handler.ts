import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { computeTimeline, generateSrt, inspectFrames } from '../../contracts/index.js';
import { VideoProductError, rollbackProjectReel } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface RollbackBody {
  targetRevision?: number;
  revision?: number;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, RollbackBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const id = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/rollback',
      );
      const body = (input?.body ?? {}) as RollbackBody;
      const targetRevision = Number(body.targetRevision ?? body.revision);
      if (!Number.isInteger(targetRevision) || targetRevision < 1) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Field "targetRevision" (positive integer) is required.',
          'POST /v1/plugins/video/reels/<id>/rollback with { "targetRevision": 1 }.',
          400,
        );
      }

      const reel = await rollbackProjectReel(scope, id, targetRevision);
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
