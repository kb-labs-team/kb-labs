import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  IndexRequestSchema,
  type IndexRequest,
  type IndexResponse,
} from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, IndexRequest>): Promise<IndexResponse> {
    try {
      const req = IndexRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.index(req);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
