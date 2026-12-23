/**
 * POST /versions/sync — Sync published versions, channel pointers, and CI runs
 * from npm dist-tags, GitHub Releases, and GitHub Actions.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  VersionsSyncRequestSchema,
  type VersionsSyncResponse,
} from '../../contracts/index.js';
import { assertNoCredentialFields } from '../../core/train/index.js';
import { syncPublishedVersions } from '../../core/versions-sync.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, unknown>): Promise<VersionsSyncResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const body = VersionsSyncRequestSchema.parse(input.body ?? {});

      return await syncPublishedVersions(body, { repoRoot });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
