import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { inspectReelPin } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { id?: string; pinId?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const id = requireParam(
        input?.params?.id,
        'id',
        'GET /v1/plugins/video/reels/<id>/pins/<pinId>',
      );
      const pinId = requireParam(
        input?.params?.pinId,
        'pinId',
        'GET /v1/plugins/video/reels/<id>/pins/<pinId>',
      );
      const { pin, scene } = await inspectReelPin(scope, id, pinId);
      return {
        pin,
        ...(scene ? { scene } : {}),
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
