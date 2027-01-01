import { defineHandler, useCache, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { listAvailableBackends } from '../../backends/registry.js';
import { computeRunnerPolicyRevision } from '../../backends/policy.js';
import { buildVerifyCacheKey, type BackendVerifyResult } from '../../backends/verify.js';
import { isSecuredMode } from './operator-gate.js';

export const backendsHandler = defineHandler({
  async execute(ctx: PluginContextV3) {
    const config = await useConfig<AgentsPluginConfig>();
    const securedMode = isSecuredMode(ctx);
    const backends = listAvailableBackends({
      securedMode,
      config: config?.backends,
    });
    if (securedMode) {
      return { securedMode, backends };
    }

    const cache = useCache();
    if (!cache) {
      return { securedMode, backends };
    }

    const userId = (ctx as unknown as { caller?: { userId?: string } }).caller?.userId ?? 'local-operator';
    const scopeKey = `${ctx.tenantId ?? 'local'}:${ctx.projectId ?? ctx.cwd}:${userId}`;

    const hydrated = await Promise.all(
      backends.map(async (backend) => {
        if (backend.kind !== 'cli' || !backend.available || !backend.implemented) {
          return backend;
        }
        try {
          const policyRevision = computeRunnerPolicyRevision(config?.backends, backend.id);
          const cached = await cache.get<BackendVerifyResult>(
            buildVerifyCacheKey(backend.id, scopeKey, policyRevision),
          );
          if (!cached || (cached.status !== 'ready' && cached.status !== 'needs_login')) {
            return backend;
          }
          const hasLiveModels = cached.status === 'ready' && Array.isArray(cached.models) && cached.models.length > 0;
          return {
            ...backend,
            lastVerification: cached,
            ...(hasLiveModels
              ? {
                  models: cached.models,
                  defaultModel: backend.defaultModel ?? cached.models![0]?.id,
                }
              : {}),
          };
        } catch {
          return backend;
        }
      }),
    );

    return {
      securedMode,
      backends: hydrated,
    };
  },
});

export default backendsHandler;
