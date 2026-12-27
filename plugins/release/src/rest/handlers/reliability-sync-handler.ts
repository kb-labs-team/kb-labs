/**
 * POST /reliability/sync — Sync local release artifacts (`.kb/release/history`,
 * `.kb/release/trains`) and GitHub Actions attempt-level runs into the canonical
 * `documentDatabase` ledger.
 */

import { defineHandler, findRepoRoot, type RestInput, useConfig, rethrowForRest } from '@kb-labs/sdk';
import {
  ReliabilitySyncRequestSchema,
  type ReliabilitySyncResponse,
} from '../../contracts/index.js';
import { syncReleaseReliability } from '../../core/reliability-sync.js';
import { assertNoCredentialFields } from '../../core/train/index.js';
import type { ReleaseConfig } from '../../core/types.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, unknown>): Promise<ReliabilitySyncResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const body = ReliabilitySyncRequestSchema.parse(input.body ?? {});
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);

      return await syncReleaseReliability(
        {
          repo: body.repo,
          scope: body.scope,
          limit: body.limit,
          config,
        },
        { repoRoot },
      );
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
