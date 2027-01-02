import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { DropRequestSchema, type DropRequest, type DropResponse } from '../../contracts/index.js';
import { buildMindForWorkspace } from '../../platform';

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<unknown, DropRequest>): Promise<DropResponse> {
    try {
      const req = DropRequestSchema.parse(input.body ?? {});
      const mind = await buildMindForWorkspace(ctx.cwd);
      return await mind.drop(req);
    } catch (err) {
      return rethrowForRest(err);
    }
  },
});
