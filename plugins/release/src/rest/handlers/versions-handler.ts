/**
 * GET /versions — List synced published versions and channel pointers.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  VersionsListQuerySchema,
  type VersionsListResponse,
} from '../../contracts/index.js';
import { listChannelPointers, listPublishedVersions } from '../../core/versions-db.js';

export default defineHandler({
  async execute(ctx, input: RestInput<Record<string, unknown>>): Promise<VersionsListResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const query = VersionsListQuerySchema.parse(input.query ?? {});
      const storeOpts = { repoRoot };

      const [verRes, chanRes] = await Promise.all([
        listPublishedVersions(storeOpts, query),
        listChannelPointers(storeOpts),
      ]);

      return {
        versions: verRes.versions,
        channels: chanRes.pointers,
        syncedAt: verRes.syncedAt,
        source: verRes.source,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
