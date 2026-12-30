import { defineHandler, rethrowForRest, type PluginContextV3 } from '@kb-labs/sdk';
import type { SettingsResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualitySettings } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3): Promise<SettingsResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      return await getQualitySettings(env);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
