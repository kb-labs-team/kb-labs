import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { SyncUpdateRequestSchema, type SyncUpdateRequest, type SyncResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, SyncUpdateRequest>): Promise<SyncResponse> {
    try {
      const req = SyncUpdateRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.syncUpdate(req.paths, req.indexId);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
