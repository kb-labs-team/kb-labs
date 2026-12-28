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
import {
  resolveEffectiveReleaseSettings,
  toReleaseConfigOverlay,
} from '../../core/settings-store.js';
import { assertNoCredentialFields } from '../../core/train/index.js';
import type { ReleaseConfig } from '../../core/types.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, unknown>): Promise<ReliabilitySyncResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const rawBody = input.body as { limit?: unknown } | undefined;
      const body = ReliabilitySyncRequestSchema.parse(input.body ?? {});
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      const effective = resolveEffectiveReleaseSettings(repoRoot, config);
      const effectiveConfig = toReleaseConfigOverlay(effective.settings, config);
      const limit =
        rawBody !== null && typeof rawBody === 'object' && rawBody.limit !== undefined
          ? body.limit
          : effective.settings.reliability.maxSyncRuns;

      return await syncReleaseReliability(
        {
          repo: body.repo,
          scope: body.scope,
          limit,
          timeBudgetMs: 12_000,
          config: effectiveConfig,
        },
        { repoRoot },
      );
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
