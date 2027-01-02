import { defineHandler, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { listProjectReels } from '../../core/index.js';
import {
  enrichReelForOverview,
  resolveRestVideoScope,
  rethrowVideoRestError,
} from './overview-handler.js';

interface ReelsListQuery {
  q?: string;
  status?: string;
  aspect?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<ReelsListQuery>) {
    try {
      const scope = await resolveRestVideoScope(ctx, 'access');
      const rawReels = await listProjectReels(scope);
      let reels = await Promise.all(
        rawReels.map((reel) => enrichReelForOverview(scope, reel)),
      );

      const query = input?.query ?? {};
      const q = query.q?.trim().toLowerCase();
      if (q) {
        reels = reels.filter(
          (r) =>
            r.id.toLowerCase().includes(q) ||
            r.title.toLowerCase().includes(q) ||
            r.brief.toLowerCase().includes(q),
        );
      }

      const aspect = query.aspect?.trim();
      if (aspect && (aspect === '16:9' || aspect === '9:16' || aspect === '1:1')) {
        reels = reels.filter((r) => r.defaultAspect === aspect || r.targets.includes(aspect));
      }

      const status = query.status?.trim();
      if (status === 'ready') {
        reels = reels.filter((r) => r.summary.readyExports > 0);
      } else if (status === 'attention') {
        reels = reels.filter((r) => r.summary.lintErrors > 0 || r.summary.lintWarnings > 0);
      } else if (status === 'draft') {
        reels = reels.filter((r) => r.summary.readyExports === 0);
      }

      return {
        reels,
        total: reels.length,
      };
    } catch (error) {
      rethrowVideoRestError(error);
    }
  },
});
