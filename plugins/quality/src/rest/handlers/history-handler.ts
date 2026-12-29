import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { HistoryResponse } from '../../contracts/index.js';
import { getTrackBHistory } from '../../core/index.js';

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<{ branch?: string; limit?: string | number }>,
  ): Promise<HistoryResponse> {
    try {
      ctx.caller.requirePermission('access');
      const rawLimit = input?.query?.limit;
      const limit =
        typeof rawLimit === 'number'
          ? rawLimit
          : typeof rawLimit === 'string' && rawLimit.trim()
            ? Number.parseInt(rawLimit, 10)
            : undefined;

      return await getTrackBHistory(ctx.platform.documentDatabase, {
        branch: input?.query?.branch,
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
