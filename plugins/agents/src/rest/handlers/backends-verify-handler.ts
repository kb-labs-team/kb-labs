import { defineHandler, PluginError, rethrowForRest, useCache, useConfig, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { isAgentBackendId } from '../../backends/types.js';
import { computeRunnerPolicyRevision } from '../../backends/policy.js';
import {
  BACKEND_VERIFY_CACHE_TTL_MS,
  buildVerifyCacheKey,
  verifyCliBackend,
} from '../../backends/verify.js';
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
      const result = await verifyCliBackend({
        backendId,
        config: config?.backends,
        securedMode,
      });

      if (result.status === 'ready' || result.status === 'needs_login') {
        const cache = useCache();
        if (cache) {
          const userId = (ctx as unknown as { caller?: { userId?: string } }).caller?.userId ?? 'local-operator';
          const scopeKey = `${ctx.tenantId ?? 'local'}:${ctx.projectId ?? ctx.cwd}:${userId}`;
          const policyRevision = computeRunnerPolicyRevision(config?.backends, backendId);
          try {
            await cache.set(
              buildVerifyCacheKey(backendId, scopeKey, policyRevision),
              result,
              BACKEND_VERIFY_CACHE_TTL_MS,
            );
          } catch {
            // Non-fatal: explicit verification result is still returned directly.
          }
        }
      }

      return result;
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default backendsVerifyHandler;
