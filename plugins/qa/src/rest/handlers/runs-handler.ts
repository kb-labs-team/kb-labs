import { defineHandler, rethrowForRest, useConfig, type PluginContextV3 } from '@kb-labs/sdk';
import type { QAPluginConfig } from '../../contracts/index.js';
import { aggregateQARuns, resolveScopeContext } from '../../core/index.js';

export default defineHandler({
  async execute(ctx: PluginContextV3) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { projectId } = resolveScopeContext(ctx);
      const { response } = await aggregateQARuns({
        cwd,
        projectId,
        db: ctx.platform?.documentDatabase,
        historyMaxEntries: runtimeConfig?.historyMaxEntries,
      });
      return response;
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
