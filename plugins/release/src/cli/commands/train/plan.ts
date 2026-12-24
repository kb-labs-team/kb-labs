/**
 * `kb release train plan` — build a sealed 4-track `kb.release-train/1` plan.
 */

import { execFileSync } from 'node:child_process';
import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  planReleaseTrain,
  type ReleaseTrainManifest,
  type TrainChannel,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { emitReleaseActivity, RELEASE_ACTIVITY_EVENTS } from '../../../infra/activity.js';
import { collectBreakingOverrides, formatTrainError } from './helpers.js';

export interface TrainPlanFlags {
  channel: TrainChannel;
  version: string;
  commit?: string;
  'sdk-version'?: string;
  'previous-train'?: string;
  'previous-commit'?: string;
  'build-number'?: number;
  breaking?: string | string[];
  'non-breaking'?: string | string[];
  json?: boolean;
}

function resolveHeadCommit(repoRoot: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf-8' }).trim();
}

export default defineCommand({
  id: 'release:train:plan',
  description: 'Build a 4-track release train plan (platform, 8 images, native, changed-only marketplace)',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainPlanFlags>): Promise<CommandResult<ReleaseTrainManifest | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const commit = flags.commit ?? resolveHeadCommit(repoRoot);
        const breakingChanges = collectBreakingOverrides(flags.breaking, flags['non-breaking']);

        const plan = planReleaseTrain({
          channel: flags.channel,
          version: flags.version,
          commit,
          sdkVersion: flags['sdk-version'],
          previousTrainId: flags['previous-train'],
          previousCommit: flags['previous-commit'],
          buildNumber: flags['build-number'],
          breakingChanges: breakingChanges.length > 0 ? breakingChanges : undefined,
          repoRoot,
        });

        ctx.platform?.logger?.info?.('Release train plan created', {
          trainId: plan.trainId,
          channel: plan.channel,
          planSha256: plan.planSha256,
          upgradeClass: plan.compatibilityMatrix.upgradeClass,
          classification: plan.compatibilityMatrix.classification,
        });

        await emitReleaseActivity(
          RELEASE_ACTIVITY_EVENTS.PLANNED,
          `Planned release train ${plan.trainId} (${plan.channel}, ${plan.compatibilityMatrix.classification ?? plan.compatibilityMatrix.upgradeClass})`,
          {
            logger: ctx.platform?.logger,
            references: [
              { kind: 'release-train', id: plan.trainId, label: plan.trainId },
              { kind: 'version', id: plan.version, label: plan.version },
            ],
          },
        );

        if (flags.json) {
          return plan;
        }

        ctx.ui?.sideBox?.({
          title: `Release Train Plan — ${plan.trainId}`,
          sections: [
            {
              header: 'Identity',
              items: [
                `Channel: ${plan.channel}`,
                `Version: ${plan.version}`,
                `Commit: ${plan.commit.slice(0, 12)}`,
                `Plan SHA-256: ${plan.planSha256}`,
                `Upgrade class: ${plan.compatibilityMatrix.upgradeClass}`,
              ],
            },
            {
              header: 'Tracks',
              items: [
                `Platform: ${plan.platform.candidateId} (${plan.platform.distTag}@${plan.platform.version})`,
                `Images: ${plan.images.count} (${plan.images.tags.join(', ')})`,
                `Native: ${plan.native.assets.length} asset(s) (prerelease=${plan.native.prerelease})`,
                `Marketplace: ${plan.marketplace.published.length} publish, ${plan.marketplace.reused.length} reused`,
              ],
            },
          ],
          status: 'success',
        });

        return plan;
      } catch (err) {
        const formatted = formatTrainError(err);
        return { ok: false, error: formatted };
      }
    },
  },
});
