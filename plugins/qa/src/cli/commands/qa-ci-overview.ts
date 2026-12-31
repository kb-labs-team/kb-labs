import { resolve } from 'node:path';
import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { analyzeCiReliability, getLatestCiSloSummary, loadCiDossiers } from '../../core/index.js';
import type { QaCiOverviewFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<QaCiOverviewFlags>, unknown>({
  id: 'qa:ci-overview',
  description: 'Show a compact read-only CI reliability overview from captured dossiers and CI SLO snapshots',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaCiOverviewFlags>): Promise<CommandResult> {
      const cwd = ctx.cwd ?? process.cwd();
      const inputPath = resolve(cwd, input.flags.input);
      const dossiers = loadCiDossiers(inputPath);
      const slo = await getLatestCiSloSummary(ctx);
      if (dossiers.length === 0 && !slo) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: `No CI dossiers were found under ${inputPath}.`,
            hint: 'Run `kb qa ci evidence create` in CI or ingest a SLO snapshot with `kb qa ci evidence update --slo-snapshot <path>`.',
          },
        };
      }
      const overview = {
        ...analyzeCiReliability(dossiers),
        ...(slo ? { slo } : {}),
      };
      if (input.flags.json) {
        return overview;
      }
      const sections: Array<{ header: string; items: string[] }> = [
        {
          header: 'Summary',
          items: [
            `failed runs: ${overview.failedRuns}`,
            `failed before tests: ${overview.failedBeforeTests}`,
            `evidence: ${overview.collection.complete} complete, ${overview.collection.partial} partial`,
          ],
        },
        {
          header: 'Top findings',
          items:
            overview.findings.length > 0
              ? overview.findings.map(
                  (finding) =>
                    `${finding.fingerprint} — ${finding.occurrences} occurrence(s), ${(
                      finding.confidence * 100
                    ).toFixed(0)}% confidence; ${finding.affectedJobs.join(', ')}`,
                )
              : ['No failed CI steps in the captured evidence.'],
        },
      ];
      if (slo) {
        const keyMetrics = slo.metrics
          .filter((m) => m.group === 'ci' || m.group === 'resources')
          .slice(0, 8)
          .map((m) => `${m.id}: ${m.value === null ? 'n/a' : `${m.value}${m.unit === 'pct' ? '%' : ` ${m.unit}`}`} (${m.status})`);
        sections.push({
          header: `CI SLO (${slo.overallStatus}, ${slo.windowDays}d)`,
          items: [
            ...(slo.cacheUsage ? [`cache: ${slo.cacheUsage.gb} / 10 GB (${slo.cacheUsage.count} entries)`] : []),
            `breaches: ${slo.breachCount}, warnings: ${slo.warnCount}`,
            ...(slo.consecutiveBreachAlerts.length > 0
              ? [`alerts (>=2 consecutive): ${slo.consecutiveBreachAlerts.join(', ')}`]
              : []),
            ...keyMetrics,
          ],
        });
      }
      ctx.ui?.success?.(
        `CI reliability (${overview.runsAnalyzed} run${overview.runsAnalyzed === 1 ? '' : 's'})`,
        { sections },
      );
      return {};
    },
  },
});
