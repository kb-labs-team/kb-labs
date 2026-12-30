import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { OverviewResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityOverview } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<{ window?: string }>,
  ): Promise<OverviewResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      return await getQualityOverview(env, input?.query?.window);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
