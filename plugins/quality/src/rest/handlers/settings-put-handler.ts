import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, updateQualitySettings } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, UpdateSettingsRequest>,
  ): Promise<UpdateSettingsResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.MANAGE);
      const env = await createExecutionEnv(ctx);
      return await updateQualitySettings(env, input?.body as UpdateSettingsRequest);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
