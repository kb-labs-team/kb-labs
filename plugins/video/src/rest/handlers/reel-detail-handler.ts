import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { VideoProductError, buildReelDetailBundle } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<{ revision?: string | number }, unknown, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(input?.params?.id, 'id', '/v1/plugins/video/reels/<id>');
      const rawRev = input?.query?.revision;
      let revision: number | undefined;
      if (rawRev !== undefined && rawRev !== '') {
        revision = Number(rawRev);
        if (!Number.isInteger(revision) || revision < 1) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Query parameter "revision" must be a positive integer.',
            'Request /v1/plugins/video/reels/<id>?revision=1.',
            400,
          );
        }
      }
      return await buildReelDetailBundle(scope, id, revision);
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
