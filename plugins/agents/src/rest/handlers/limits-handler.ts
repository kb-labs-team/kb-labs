import { defineHandler, useCache, useConfig, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { isAgentBackendId, type AgentBackendId } from '../../backends/types.js';
import { getAgentLimitsAsync } from '../../backends/limits.js';
import { isSecuredMode } from './operator-gate.js';

export const limitsHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput) {
    const config = await useConfig<AgentsPluginConfig>();
    const securedMode = isSecuredMode(ctx);
    const query = (input.query ?? {}) as Record<string, unknown>;
    const rawBackend = query.backendId;
    const backendId: AgentBackendId | undefined = isAgentBackendId(rawBackend) ? rawBackend : undefined;
    const rawModel = query.modelId;
    const modelId = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim().slice(0, 120) : undefined;
    const userId = (ctx as unknown as { caller?: { userId?: string } }).caller?.userId ?? 'local-operator';
    const scopeKey = `${ctx.tenantId ?? 'local'}:${ctx.projectId ?? ctx.cwd}:${userId}`;

    const result = await getAgentLimitsAsync({
      securedMode,
      config: config?.backends,
      backendId,
      modelId,
      scopeKey,
      cache: useCache() ?? undefined,
    });
    return result;
  },
});

export default limitsHandler;
