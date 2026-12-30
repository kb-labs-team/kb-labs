import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { QualityStandardReferenceResponse } from '../../contracts/index.js';
import { createExecutionEnv, resolveQualityStandardReference } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { id?: string }>,
  ): Promise<QualityStandardReferenceResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      return await resolveQualityStandardReference(env, input?.params?.id ?? '');
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
