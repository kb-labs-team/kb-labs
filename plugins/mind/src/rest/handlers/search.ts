import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  SearchRequestSchema,
  type SearchRequest,
  type SearchResponse,
} from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, SearchRequest>): Promise<SearchResponse> {
    try {
      const req = SearchRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.search(req);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
