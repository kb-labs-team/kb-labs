import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import {
  QueryRequestSchema,
  type QueryRequest,
  type AgentResponse,
} from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, QueryRequest>): Promise<AgentResponse> {
    try {
      const req = QueryRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.ask(req);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
