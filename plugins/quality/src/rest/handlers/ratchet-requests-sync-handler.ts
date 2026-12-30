import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type SyncRatchetExceptionsRequest,
  type SyncRatchetExceptionsResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, syncRatchetExceptionDecisions } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, Partial<SyncRatchetExceptionsRequest>>,
  ): Promise<SyncRatchetExceptionsResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
      const env = await createExecutionEnv(ctx);
      return await syncRatchetExceptionDecisions(env, input?.body ?? undefined);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
