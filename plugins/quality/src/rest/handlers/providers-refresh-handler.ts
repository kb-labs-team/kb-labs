import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type ProviderRefreshRequest,
  type ProviderRefreshResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, refreshQualityProviders } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, Partial<ProviderRefreshRequest>>,
  ): Promise<ProviderRefreshResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
      const env = await createExecutionEnv(ctx);
      return await refreshQualityProviders(env, input?.body);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
