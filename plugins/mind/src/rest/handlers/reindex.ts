import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { ReindexRequestSchema, type ReindexRequest, type IndexResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, ReindexRequest>): Promise<IndexResponse> {
    try {
      const req = ReindexRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.reindex(req);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
