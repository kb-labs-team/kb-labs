import { defineHandler, rethrowForRest, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { QAAttentionResponse, QAPluginConfig } from '../../contracts/index.js';
import {
  aggregateQARuns,
  listQAProposals,
  resolveEffectiveQAConfig,
  resolveScopeContext,
} from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3): Promise<QAAttentionResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { config } = resolveEffectiveQAConfig(cwd, runtimeConfig);
      const { projectId } = resolveScopeContext(ctx);

      const proposals = await listQAProposals({ ctx, status: 'pending', limit: 1 });
      let failedRuns = 0;
      if (config.attentionMode === 'pending_and_failures') {
        const { response } = await aggregateQARuns({
          cwd,
          projectId,
          db: ctx.platform?.documentDatabase,
          historyMaxEntries: config.historyMaxEntries,
        });
        failedRuns = response.recent.filter((r) => r.status === 'failed').length;
      }

      const count =
        config.attentionMode === 'off'
          ? 0
          : config.attentionMode === 'pending_and_failures'
            ? proposals.pendingCount + (failedRuns > 0 ? 1 : 0)
            : proposals.pendingCount;

      return {
        count,
        pendingProposals: proposals.pendingCount,
        failedRuns,
        mode: config.attentionMode,
      };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
