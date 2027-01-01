import { defineHandler, PluginError, rethrowForRest, useConfig, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { isAgentBackendId } from '../../backends/types.js';
import { verifyCliBackend } from '../../backends/verify.js';
import { assertHumanOperator, isSecuredMode } from './operator-gate.js';

export const backendsVerifyHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    try {
      const securedMode = isSecuredMode(ctx);
      if (securedMode) {
        throw new PluginError(
          'Local CLI backend verification is disabled in secured mode.',
          'KB_AUTH_FORBIDDEN',
          { permission: 'backend:verify' },
          'Use the built-in KB Labs Native runner in secured mode.',
        );
      }

      // Reject non-human / delegated tokens (kbl_pat_*, kbl_app_*, host-runner)
      assertHumanOperator(ctx);

      const params = input.params as Record<string, unknown> | undefined;
      const backendId = params?.backendId;
      if (!isAgentBackendId(backendId)) {
        throw new PluginError(
          'Invalid backend ID.',
          'KB_RUNTIME_INPUT_INVALID',
          { field: 'backendId' },
          'Provide a valid backend identifier such as codex or native.',
        );
      }

      const config = await useConfig<AgentsPluginConfig>();
      return await verifyCliBackend({
        backendId,
        config: config?.backends,
        securedMode,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default backendsVerifyHandler;
