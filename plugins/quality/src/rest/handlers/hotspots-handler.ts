import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { HotspotsResponse } from '../../contracts/index.js';
import { createExecutionEnv, getQualityHotspots } from '../../core/index.js';

interface HotspotsQuery {
  window?: string;
  filter?: string;
  zone?: string;
  search?: string;
  limit?: string | number;
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<HotspotsQuery>,
  ): Promise<HotspotsResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      const q = input?.query;
      const parsedLimit =
        typeof q?.limit === 'number'
          ? q.limit
          : typeof q?.limit === 'string' && q.limit.trim()
            ? Number.parseInt(q.limit, 10)
            : undefined;

      return await getQualityHotspots(env, {
        window: q?.window,
        filter: q?.filter,
        zone: q?.zone,
        search: q?.search,
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
