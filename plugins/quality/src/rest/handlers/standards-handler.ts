import { defineHandler, rethrowForRest, type PluginContextV3 } from '@kb-labs/sdk';
import type { StandardsResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityStandards } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3): Promise<StandardsResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      return await getQualityStandards(env);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
