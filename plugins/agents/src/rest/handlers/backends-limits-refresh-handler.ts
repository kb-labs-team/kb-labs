import { defineHandler, PluginError, rethrowForRest, useCache, useConfig, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { isAgentBackendId } from '../../backends/types.js';
import { resolveRunnerAccess } from '../../backends/policy.js';
import { refreshBackendLimits } from '../../backends/limits.js';
import { assertHumanOperator, isSecuredMode } from './operator-gate.js';

export const backendsLimitsRefreshHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    try {
      const securedMode = isSecuredMode(ctx);
      if (securedMode) {
        throw new PluginError(
          'Local CLI runner limit refresh is disabled in secured mode.',
          'KB_AUTH_FORBIDDEN',
          { permission: 'backend:limits' },
          'Use the built-in KB Labs Native runner in secured mode.',
        );
      }

      // Reject non-human / delegated tokens before touching cache or single-flight map.
      assertHumanOperator(ctx);

      const params = input.params as Record<string, unknown> | undefined;
      const backendId = params?.backendId;
      if (!isAgentBackendId(backendId)) {
        throw new PluginError(
          'Invalid backend ID.',
          'KB_RUNTIME_INPUT_INVALID',
          { field: 'backendId' },
          'Provide a valid backend identifier such as agy, codex, or native.',
        );
      }

      const config = await useConfig<AgentsPluginConfig>();
      const access = resolveRunnerAccess({
        backendId,
        operation: 'limits',
        securedMode,
        config: config?.backends,
      });
      if (!access.allowed) {
        throw new PluginError(
          access.reason ?? `Runner "${backendId}" is disabled.`,
          access.code === 'KB_BACKEND_UNAVAILABLE' ? 'KB_RUNTIME_INPUT_INVALID' : 'KB_AUTH_FORBIDDEN',
          { permission: `backend:${backendId}:limits` },
        );
      }

      const body = (input.body ?? {}) as Record<string, unknown>;
      const query = (input.query ?? {}) as Record<string, unknown>;
      const rawModel = body.modelId ?? query.modelId;
      const modelId = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim().slice(0, 120) : undefined;
      const userId = (ctx as unknown as { caller?: { userId?: string } }).caller?.userId ?? 'local-operator';
      const scopeKey = `${ctx.tenantId ?? 'local'}:${ctx.projectId ?? ctx.cwd}:${userId}`;

      return await refreshBackendLimits(
        {
          securedMode,
          config: config?.backends,
          backendId,
          modelId,
          scopeKey,
          cache: useCache() ?? undefined,
        },
        backendId,
      );
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default backendsLimitsRefreshHandler;
