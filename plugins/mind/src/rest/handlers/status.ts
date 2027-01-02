import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { StatusQuerySchema, type StatusResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<{ indexId?: string }, unknown>,
  ): Promise<StatusResponse> {
    try {
      const query = StatusQuerySchema.parse(input.query ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.status(query.indexId);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
