import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { SyncQuerySchema, type SyncStatusResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<{ indexId?: string }, unknown>,
  ): Promise<SyncStatusResponse> {
    try {
      const query = SyncQuerySchema.parse(input.query ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.syncStatus(query.indexId);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
