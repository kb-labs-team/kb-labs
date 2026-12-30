import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QUALITY_RBAC_PERMISSIONS,
  type CreateRatchetExceptionRequest,
  type CreateRatchetExceptionResponse,
} from '../../contracts/index.js';
import { createExecutionEnv, requestRatchetException } from '../../core/index.js';
import { createInvalidInputError } from '../../utils/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, CreateRatchetExceptionRequest>,
  ): Promise<CreateRatchetExceptionResponse> {
    try {
      ctx.caller.requirePermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);
      const body = input?.body;
      if (!body || typeof body !== 'object') {
        throw createInvalidInputError(
          'Missing debt-ceiling exception request payload.',
          'Provide { standardId: string, reason: string }.',
        );
      }
      const env = await createExecutionEnv(ctx);
      return await requestRatchetException(env, body);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
