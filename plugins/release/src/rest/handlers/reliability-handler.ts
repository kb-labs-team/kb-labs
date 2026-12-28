/**
 * GET /reliability — Compute release reliability analytics from the canonical
 * 3-entity ledger in `documentDatabase`.
 *
 * Never falls back to `.kb/release/registry-cache.json`. When `documentDatabase`
 * is unavailable, returns `healthState: 'degraded'` with `storageStatus: 'unavailable'`
 * and `metrics: null`.
 */

import { defineHandler, findRepoRoot, type RestInput, useConfig, rethrowForRest } from '@kb-labs/sdk';
import {
  ReliabilityQuerySchema,
  type ReliabilityAnalyticsResponse,
} from '../../contracts/index.js';
import { computeReliabilityAnalytics } from '../../core/reliability-analytics.js';
import { listReliabilityLedger } from '../../core/reliability-db.js';
import { resolveReliabilityRepo } from '../../core/reliability-sync.js';
import {
  resolveEffectiveReleaseSettings,
  toReleaseConfigOverlay,
} from '../../core/settings-store.js';
import type { ReleaseConfig } from '../../core/types.js';

export default defineHandler({
  async execute(ctx, input: RestInput<Record<string, unknown>>): Promise<ReliabilityAnalyticsResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const query = ReliabilityQuerySchema.parse(input.query ?? {});
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      const effective = resolveEffectiveReleaseSettings(repoRoot, config);
      const effectiveConfig = toReleaseConfigOverlay(effective.settings, config);
      const repo = await resolveReliabilityRepo({ repoRoot, config: effectiveConfig });

      const ledger = await listReliabilityLedger(
        { repoRoot },
        { scope: query.scope },
      );

      return computeReliabilityAnalytics({
        storageStatus: ledger.storageStatus,
        window: query.window,
        executions: ledger.executions,
        attempts: ledger.attempts,
        events: ledger.events,
        lastSyncedAt: ledger.lastSyncedAt,
        repo,
        channel: query.channel,
        operation: query.operation,
        track: query.track,
        cfrScope: effective.settings.reliability.cfrScope,
        minSampleSize: effective.settings.reliability.minSampleSize,
        staleAfterMs: effective.settings.reliability.staleAfterHours * 60 * 60 * 1000,
        limit: query.limit,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
