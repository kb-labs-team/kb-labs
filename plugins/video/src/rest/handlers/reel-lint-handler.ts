import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  AspectRatioSchema,
  computeTimeline,
  inspectFrames,
  type AspectRatio,
} from '../../contracts/index.js';
import { VideoProductError, getProjectReel } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface ReelLintQuery {
  revision?: string | number;
  aspect?: string;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ReelLintQuery, unknown, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(input?.params?.id, 'id', 'GET /v1/plugins/video/reels/<id>/lint');
      const query = input?.query ?? {};
      let revision: number | undefined;
      if (query.revision !== undefined && query.revision !== '') {
        revision = Number(query.revision);
        if (!Number.isInteger(revision) || revision < 1) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Query parameter "revision" must be a positive integer.',
            'Pass ?revision=1 or omit revision.',
            400,
          );
        }
      }

      const reel = await getProjectReel(scope, id, revision);
      let aspects: readonly AspectRatio[] = reel.targets;
      if (query.aspect?.trim()) {
        aspects = [AspectRatioSchema.parse(query.aspect.trim())];
      }

      return {
        reelId: reel.id,
        revision: reel.revision,
        lint: inspectFrames(reel, aspects),
        timeline: computeTimeline(reel),
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
