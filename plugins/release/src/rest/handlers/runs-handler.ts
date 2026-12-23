/**
 * GET /runs — List tracked GitHub Actions release runs from documentDatabase / file cache.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  ReleaseRunsListQuerySchema,
  type ReleaseRunsListResponse,
} from '../../contracts/index.js';
import { listCiRuns } from '../../core/versions-db.js';

export default defineHandler({
  async execute(ctx, input: RestInput<Record<string, unknown>>): Promise<ReleaseRunsListResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const query = ReleaseRunsListQuerySchema.parse(input.query ?? {});

      return await listCiRuns({ repoRoot }, query);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
