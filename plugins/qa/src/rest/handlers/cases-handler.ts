import {
  defineHandler,
  rethrowForRest,
  useConfig,
  type PluginContextV3,
  type RestInput,
} from '@kb-labs/sdk';
import type { QAPluginConfig, QASurfaceKind } from '../../contracts/index.js';
import {
  aggregateQARuns,
  getOrBuildQAIndexSnapshot,
  queryQACasesList,
  queryQAUnmappedSurfaces,
  resolveScopeContext,
} from '../../core/index.js';

interface CasesQuery {
  kind?: string;
  scope?: 'release' | 'all';
  slice?: 'all' | 'blockers' | 'outside-release' | 'unmapped';
  surfaceKind?: QASurfaceKind;
  module?: string;
  status?: string;
  category?: string;
  q?: string;
  offset?: string;
  limit?: string;
}

export default defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput<CasesQuery>) {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const runtimeConfig = await useConfig<QAPluginConfig>();
      const { projectId } = resolveScopeContext(ctx);
      const { stepStatusesByProfile } = await aggregateQARuns({
        cwd,
        projectId,
        db: ctx.platform?.documentDatabase,
        historyMaxEntries: runtimeConfig?.historyMaxEntries,
      });

      const snapshot = await getOrBuildQAIndexSnapshot({
        cwd,
        runtimeConfig,
        cache: ctx.platform?.cache,
        stepStatusesByProfile,
      });

      const query = input.query ?? {};
      const offset = query.offset ? Number.parseInt(query.offset, 10) : 0;
      const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;

      if (query.kind === 'unmapped' || query.slice === 'unmapped') {
        return queryQAUnmappedSurfaces(snapshot, {
          kind: query.surfaceKind,
          module: query.module,
          q: query.q,
          offset: Number.isFinite(offset) ? offset : 0,
          limit: Number.isFinite(limit) ? limit : 50,
        });
      }

      return queryQACasesList(snapshot, {
        scope: query.scope,
        slice:
          query.slice === 'blockers' || query.slice === 'outside-release'
            ? query.slice
            : 'all',
        module: query.module,
        status: query.status,
        category: query.category,
        q: query.q,
        offset: Number.isFinite(offset) ? offset : 0,
        limit: Number.isFinite(limit) ? limit : 50,
      });
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
