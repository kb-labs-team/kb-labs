import { defineHandler, rethrowForRest, type PluginContextV3 } from '@kb-labs/sdk';
import type { ArchitectureResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityArchitecture } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3): Promise<ArchitectureResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      return await getQualityArchitecture(env);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
