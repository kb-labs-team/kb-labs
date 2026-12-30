import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  defineCommand,
  useConfig,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  parseCiSloSnapshot,
  type CiSloIngestResult,
  type QAPluginConfig,
} from '../../contracts/index.js';
import { GithubActionsProvider, ingestCiSloSnapshot } from '../../core/index.js';
import type { QaCiEvidenceSyncFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<QaCiEvidenceSyncFlags>, unknown>({
  id: 'qa:ci-evidence-sync',
  description: 'Download new CI evidence artifacts into the local QA cache and/or ingest a CI SLO snapshot',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<QaCiEvidenceSyncFlags>): Promise<CommandResult> {
      const config = await useConfig<QAPluginConfig>();
      const repository = input.flags.repository ?? config?.ci?.repository ?? process.env.GITHUB_REPOSITORY;
      const sloSnapshotFlag = input.flags['slo-snapshot'];
      const cwd = ctx.cwd ?? process.cwd();

      if (!repository && !sloSnapshotFlag) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_COMMAND_FAILED',
            message: 'GitHub repository is required',
            hint: 'Configure `plugins.qa.ci.repository` in kb.config.jsonc, pass `--repository owner/repo`, or pass `--slo-snapshot <path>`.',
          },
        };
      }

      let parsedSloSnapshot: ReturnType<typeof parseCiSloSnapshot> | undefined;
      if (sloSnapshotFlag) {
        try {
          const snapshotPath = resolve(cwd, sloSnapshotFlag);
          const raw = JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown;
          parsedSloSnapshot = parseCiSloSnapshot(raw);
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_INPUT_INVALID',
              message: error instanceof Error ? error.message : String(error),
              hint: 'Pass a valid kb.ci-slo-snapshot/v1 JSON file emitted by scripts/ci/ci-job-metrics.mjs.',
            },
          };
        }
      }

      const output = resolve(cwd, input.flags.output);
      if (input.flags['dry-run']) {
        return {
          dryRun: true,
          ...(repository ? { repository, workflow: input.flags.workflow, limit: input.flags.limit, output } : {}),
          ...(parsedSloSnapshot
            ? {
                sloSnapshot: {
                  repo: parsedSloSnapshot.repo,
                  generatedAt: parsedSloSnapshot.generatedAt,
                  overallStatus: parsedSloSnapshot.overallStatus,
                  metricsCount: parsedSloSnapshot.metrics.length,
                },
              }
            : {}),
        };
      }

      let sloIngest: CiSloIngestResult | undefined;
      if (parsedSloSnapshot) {
        try {
          sloIngest = await ingestCiSloSnapshot(ctx, parsedSloSnapshot);
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'KB_RUNTIME_COMMAND_FAILED',
              message: error instanceof Error ? error.message : String(error),
              hint: 'Ensure platform documentDatabase is configured before ingesting CI SLO snapshots.',
            },
          };
        }
      }

      if (!repository || (sloSnapshotFlag && !input.flags.repository)) {
        if (input.flags.json) {
          return sloIngest!;
        }
        ctx.ui?.success?.(`Ingested CI SLO snapshot (${sloIngest!.overallStatus})`, {
          sections: [
            {
              header: 'SLO Snapshot',
              items: [
                `repo: ${sloIngest!.repo}`,
                `metrics: ${sloIngest!.metricsCount}`,
                `breaches: ${sloIngest!.breachCount}`,
                `alerts (>=2 consecutive): ${sloIngest!.consecutiveBreachAlerts.length}`,
                ...(sloIngest!.duplicate ? ['status: duplicate (skipped)'] : []),
              ],
            },
          ],
        });
        return {};
      }

      mkdirSync(output, { recursive: true });
      try {
        const result = await new GithubActionsProvider(ctx.api.shell, cwd).syncDossiers({
          repository,
          workflow: input.flags.workflow,
          limit: input.flags.limit,
          outputDir: output,
        });
        const combined = sloIngest ? { ...result, sloIngest } : result;
        if (input.flags.json) {
          return combined;
        }
        const sections = [
          {
            header: 'Runs',
            items: [
              `downloaded: ${result.downloadedRunIds.length}`,
              `cached: ${result.cachedRunIds.length}`,
              `unavailable: ${result.unavailableRunIds.length}`,
              `cache: ${output}`,
            ],
          },
        ];
        if (sloIngest) {
          sections.push({
            header: 'SLO Snapshot',
            items: [
              `overall: ${sloIngest.overallStatus}`,
              `metrics: ${sloIngest.metricsCount}`,
              `breaches: ${sloIngest.breachCount}`,
              `alerts (>=2 consecutive): ${sloIngest.consecutiveBreachAlerts.length}`,
            ],
          });
        }
        ctx.ui?.success?.('Synced CI evidence', { sections });
        return {};
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_COMMAND_FAILED',
            message: error instanceof Error ? error.message : String(error),
            hint: 'Check GH_TOKEN credentials and network connectivity, then retry.',
          },
        };
      }
    },
  },
});
