import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { refreshReelExportStatus } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { id?: string; exportId?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(
        input?.params?.id,
        'id',
        'GET /v1/plugins/video/reels/<id>/exports/<exportId>',
      );
      const exportId = requireParam(
        input?.params?.exportId,
        'exportId',
        'GET /v1/plugins/video/reels/<id>/exports/<exportId>',
      );
      const record = await refreshReelExportStatus(scope, id, exportId);
      return {
        export: record,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
