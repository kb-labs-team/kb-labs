import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type SettingsPreviewRequest,
  type SettingsPreviewResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, previewQualitySettings } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, SettingsPreviewRequest>,
  ): Promise<SettingsPreviewResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.MANAGE);
      const env = await createExecutionEnv(ctx);
      return await previewQualitySettings(env, input?.body as SettingsPreviewRequest);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
