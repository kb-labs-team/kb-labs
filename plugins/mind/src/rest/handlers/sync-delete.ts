import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { SyncDeleteRequestSchema, type SyncDeleteRequest, type SyncResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, SyncDeleteRequest>): Promise<SyncResponse> {
    try {
      const req = SyncDeleteRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.syncDelete(req.paths, req.indexId);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
