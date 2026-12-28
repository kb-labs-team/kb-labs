/**
 * `kb release reliability show` — inspect release reliability metrics, failure
 * taxonomy, and attempt-level execution history (with optional `--sync`).
 */

import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  ReliabilityQuerySchema,
  type ReliabilityAnalyticsResponse,
  type ReliabilityChannel,
  type ReliabilityWindow,
  type ReleaseOperation,
  type ReleaseTrack,
} from '../../contracts/index.js';
import { computeReliabilityAnalytics } from '../../core/reliability-analytics.js';
import { listReliabilityLedger } from '../../core/reliability-db.js';
import { resolveReliabilityRepo, syncReleaseReliability } from '../../core/reliability-sync.js';
import {
  resolveEffectiveReleaseSettings,
  toReleaseConfigOverlay,
} from '../../core/settings-store.js';
import type { ReleaseConfig } from '../../core/types.js';
import { findRepoRoot } from '../../shared/utils.js';

export interface ReliabilityCliFlags {
  window?: ReliabilityWindow;
  channel?: ReliabilityChannel;
  operation?: ReleaseOperation;
  track?: ReleaseTrack;
  scope?: string;
  repo?: string;
  sync?: boolean;
  limit?: number;
  json?: boolean;
}

function fmtPct(rate: { value: number | null; numerator: number; denominator: number }): string {
  if (rate.value === null || rate.denominator === 0) {
    return `— (n=${rate.denominator})`;
  }
  return `${Math.round(rate.value * 100)}% (${rate.numerator}/${rate.denominator})`;
}

export default defineCommand({
  id: 'release:reliability',
  description: 'Show release reliability metrics, failure taxonomy, and attempt-level history',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<ReliabilityCliFlags>,
    ): Promise<CommandResult<ReliabilityAnalyticsResponse>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      const effective = resolveEffectiveReleaseSettings(repoRoot, config);
      const effectiveConfig = toReleaseConfigOverlay(effective.settings, config);
      const query = ReliabilityQuerySchema.parse({
        window: flags.window ?? '30d',
        channel: flags.channel,
        operation: flags.operation,
        track: flags.track,
        scope: flags.scope,
        limit: flags.limit,
      });

      const warnings: string[] = [];
      if (flags.sync) {
        const syncRes = await syncReleaseReliability(
          {
            repo: flags.repo,
            scope: query.scope,
            limit: query.limit ?? effective.settings.reliability.maxSyncRuns,
            config: effectiveConfig,
          },
          { repoRoot },
        );
        warnings.push(...syncRes.warnings);
      }

      const repo = await resolveReliabilityRepo({
        repoRoot,
        explicitRepo: flags.repo,
        config: effectiveConfig,
      });
      const ledger = await listReliabilityLedger(
        { repoRoot },
        { scope: query.scope },
      );

      const analytics = computeReliabilityAnalytics({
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

      if (!flags.json) {
        const items: string[] = [
          `Window: ${analytics.window} | Health: ${analytics.healthState} | Storage: ${analytics.storageStatus}`,
          `Sample size: ${analytics.sampleSize} (min ${analytics.minSampleSize})${analytics.stale ? ' | STALE' : ''}`,
          ...(analytics.repo ? [`Repository: ${analytics.repo}`] : []),
        ];
        if (analytics.metrics) {
          items.push(
            `First-pass success: ${fmtPct(analytics.metrics.firstPassSuccessRate)}`,
            `Effective success: ${fmtPct(analytics.metrics.effectiveSuccessRate)}`,
            `Retry recovery: ${fmtPct(analytics.metrics.retryRecoveryRate)}`,
            `Change failure rate: ${fmtPct(analytics.metrics.changeFailureRate)}`,
            `Rollbacks: ${analytics.metrics.rollbackCount} (${fmtPct(analytics.metrics.rollbackSuccessRate)})`,
          );
        } else {
          items.push('Metrics unavailable: documentDatabase is not configured.');
        }
        if (warnings.length > 0) {
          items.push(`Warnings: ${warnings.join('; ')}`);
        }

        ctx.ui?.sideBox?.({
          title: 'Release Reliability',
          sections: [
            { header: 'Summary', items },
            ...(analytics.failureTaxonomy.length > 0
              ? [
                  {
                    header: 'Failure Taxonomy',
                    items: analytics.failureTaxonomy.map(
                      (f) => `${f.failureClass}: ${f.count} (${Math.round(f.share * 100)}%)`,
                    ),
                  },
                ]
              : []),
          ],
          status:
            analytics.healthState === 'degraded'
              ? 'error'
              : analytics.healthState === 'insufficient-data' || analytics.stale
                ? 'warning'
                : 'success',
        });
      }

      return analytics;
    },
  },
});
