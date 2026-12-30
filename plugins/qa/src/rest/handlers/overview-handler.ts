import { defineHandler, rethrowForRest, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { QAPluginConfig } from '../../contracts/index.js';
import {
  aggregateQARuns,
  buildQAOverviewResponse,
  getOrBuildQAIndexSnapshot,
  listQAProposals,
  resolveScopeContext,
} from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { projectId } = resolveScopeContext(ctx);
      const { stepStatusesByProfile } = await aggregateQARuns({
        cwd,
        projectId,
        db: ctx.platform?.documentDatabase,
        historyMaxEntries: runtimeConfig?.historyMaxEntries,
      });

      const [snapshot, proposals] = await Promise.all([
        getOrBuildQAIndexSnapshot({
          cwd,
          runtimeConfig,
          cache: ctx.platform?.cache,
          stepStatusesByProfile,
        }),
        listQAProposals({ ctx, status: 'pending', limit: 10 }),
      ]);

      const previews = proposals.items.slice(0, 2).map((item) => ({
        id: item.id,
        ...(item.caseId ? { caseId: item.caseId } : {}),
        ...(item.surfaceId ? { surfaceId: item.surfaceId } : {}),
        module: item.module,
        title: item.title,
        trigger: item.trigger,
        recommendedLabel:
          item.options.find((o) => o.recommended)?.label ?? item.options[0]?.label ?? 'Review',
        createdAt: item.createdAt,
      }));

      return buildQAOverviewResponse(snapshot, previews, proposals.pendingCount);
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
