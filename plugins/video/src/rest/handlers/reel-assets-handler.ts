import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { NormalizedRectSchema, type NormalizedRect } from '../../contracts/index.js';
import { importReelAsset } from '../../core/index.js';
import {
  requireParam,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface ImportAssetBody {
  id?: string;
  assetId?: string;
  label?: string;
  base64Data?: string;
  base64?: string;
  localFilePath?: string;
  file?: string;
  focusRect?: NormalizedRect;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, ImportAssetBody, { id?: string }>,
  ) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'write');
      const reelId = requireParam(
        input?.params?.id,
        'id',
        'POST /v1/plugins/video/reels/<id>/assets',
      );
      const body = (input?.body ?? {}) as ImportAssetBody;
      const focusRect =
        body.focusRect !== undefined ? NormalizedRectSchema.parse(body.focusRect) : undefined;
      const assetId = (body.id ?? body.assetId)?.trim() || undefined;
      const label = body.label?.trim() || assetId || 'Imported Asset';
      const base64Data = body.base64Data ?? body.base64;
      const localFilePath = body.localFilePath ?? body.file;

      return await importReelAsset(scope, reelId, {
        ...(assetId ? { id: assetId } : {}),
        label,
        ...(base64Data !== undefined ? { base64Data } : {}),
        ...(localFilePath !== undefined ? { localFilePath } : {}),
        ...(focusRect ? { focusRect } : {}),
      });
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
