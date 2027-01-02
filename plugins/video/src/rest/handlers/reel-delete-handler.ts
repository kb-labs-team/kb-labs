import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { deleteProjectReel } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'manage');
      const id = requireParam(input?.params?.id, 'id', 'DELETE /v1/plugins/video/reels/<id>');
      await deleteProjectReel(scope, id);
      return {
        deleted: true,
        reelId: id,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
