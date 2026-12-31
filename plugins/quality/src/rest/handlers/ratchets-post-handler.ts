import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type RatchetMutationRequest,
  type RatchetMutationResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, mutateQualityRatchet } from '../../core/index.js';
import { createInvalidInputError } from '../../utils/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, RatchetMutationRequest>,
  ): Promise<RatchetMutationResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
      const body = input?.body;
      if (!body || typeof body !== 'object') {
        throw createInvalidInputError(
          'Missing ratchet mutation payload.',
          'Provide { action: "freeze" | "tighten" | "lock-strict", standardId: string }.',
        );
      }
      if (body.action === 'freeze') {
        ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.MANAGE);
      }
      const env = await createExecutionEnv(ctx);
      return await mutateQualityRatchet(env, body);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
