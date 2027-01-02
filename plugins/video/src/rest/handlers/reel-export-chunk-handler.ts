import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { VideoProductError, readReelExportChunk } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface ExportChunkQuery {
  offset?: string | number;
  limit?: string | number;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<ExportChunkQuery, unknown, { id?: string; exportId?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(
        input?.params?.id,
        'id',
        'GET /v1/plugins/video/reels/<id>/exports/<exportId>/chunk',
      );
      const exportId = requireParam(
        input?.params?.exportId,
        'exportId',
        'GET /v1/plugins/video/reels/<id>/exports/<exportId>/chunk',
      );

      const query = input?.query ?? {};
      const offset =
        query.offset !== undefined && query.offset !== '' ? Number(query.offset) : 0;
      const limit =
        query.limit !== undefined && query.limit !== '' ? Number(query.limit) : 393_216;

      if (!Number.isFinite(offset) || offset < 0) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Query parameter "offset" must be a non-negative integer.',
          'Request ?offset=0&limit=393216.',
          400,
        );
      }
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new VideoProductError(
          'KB_RUNTIME_INPUT_INVALID',
          'Query parameter "limit" must be a positive integer.',
          'Request ?offset=0&limit=393216.',
          400,
        );
      }

      return await readReelExportChunk(scope, id, exportId, offset, limit);
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
