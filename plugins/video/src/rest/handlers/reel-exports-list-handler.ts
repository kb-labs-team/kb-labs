import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  getProjectReel,
  listReelExports,
  refreshReelExportStatus,
} from '../../core/index.js';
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
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(
        input?.params?.id,
        'id',
        'GET /v1/plugins/video/reels/<id>/exports',
      );
      const reel = await getProjectReel(scope, id);
      const rawExports = await listReelExports(scope, reel.id);
      const exports = await Promise.all(
        rawExports.map((e) =>
          refreshReelExportStatus(scope, reel.id, e.id).catch(() => e),
        ),
      );
      return {
        reelId: reel.id,
        exports,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
