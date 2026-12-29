/**
 * `kb release versions publish` — approval-bound promotion dispatch
 * (`release-deliver-candidate.yml`).
 */

import semver from 'semver';
import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import type { TrainChannel, VersionPromoteResponse } from '../../contracts/index.js';
import {
  ReleaseTrainError,
  computeDirectPromoteDigest,
  createApprovalBinding,
  dispatchVersionPromote,
  findMatchingTrainPlan,
} from '../../core/train/index.js';
import { findRepoRoot } from '../../shared/utils';
import { emitReleaseActivity, RELEASE_ACTIVITY_EVENTS } from '../../infra/activity.js';

export interface VersionsPromoteFlags {
  version: string;
  target: TrainChannel;
  'candidate-run-id': string;
  'candidate-id': string;
  commit: string;
  digest: string;
  'approved-by': string;
  'plan-sha256'?: string;
  repo?: string;
  json?: boolean;
}

export default defineCommand({
  id: 'release:versions:promote',
  description: 'Dispatch approval-bound promotion workflow for a verified candidate version',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<VersionsPromoteFlags>,
    ): Promise<CommandResult<VersionPromoteResponse | { ok: false; error: { code: string; message: string; hint: string } }>> {
      const { flags } = input;
      const repoRoot = await findRepoRoot(ctx.cwd || process.cwd());

      try {
        if (!flags['approved-by']?.trim()) {
          throw new ReleaseTrainError(
            'RELEASE_APPROVAL_REQUIRED',
            'Flag --approved-by is required for version promotion.',
          );
        }

        const target = String(flags.target ?? '').trim();
        if (target !== 'canary' && target !== 'stable') {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --target "${target}": expected "canary" or "stable".`,
          );
        }
        const version = String(flags.version ?? '').trim();
        if (!semver.valid(version)) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --version "${version}": expected a valid SemVer version.`,
          );
        }
        const hasPrerelease = Boolean(semver.prerelease(version)?.length);
        if (target === 'canary' && !hasPrerelease) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Canary version "${version}" must include a prerelease identifier (e.g. 2.125.0-canary.abc123def).`,
          );
        }
        if (target === 'stable' && hasPrerelease) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Stable version "${version}" must not include a prerelease identifier.`,
          );
        }
        const candidateRunId = String(flags['candidate-run-id'] ?? '').trim();
        if (!/^\d+$/.test(candidateRunId) || candidateRunId === '0') {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --candidate-run-id "${candidateRunId}": expected a positive numeric workflow run ID.`,
          );
        }
        const candidateId = String(flags['candidate-id'] ?? '').trim();
        if (!/^[a-zA-Z0-9._-]+$/.test(candidateId)) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --candidate-id "${candidateId}": expected alphanumeric characters, dots, underscores, or hyphens.`,
          );
        }
        const commit = String(flags.commit ?? '').trim();
        if (!/^[0-9a-f]{40}$/i.test(commit)) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --commit "${commit}": expected a full 40-character hexadecimal Git SHA.`,
          );
        }
        const digest = String(flags.digest ?? '').trim();
        if (!/^[0-9a-f]{64}$/i.test(digest)) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --digest "${digest}": expected a 64-character hexadecimal SHA-256 digest.`,
          );
        }
        const repo = flags.repo !== undefined ? String(flags.repo).trim() : undefined;
        if (repo !== undefined && !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)) {
          throw new ReleaseTrainError(
            'TRAIN_VALIDATION_FAILED',
            `Invalid --repo "${repo}": expected "owner/repo".`,
          );
        }

        const approvedBy = flags['approved-by'].trim();
        const matchedPlan = flags['plan-sha256']
          ? findMatchingTrainPlan(repoRoot, flags['plan-sha256'])
          : null;
        const approval = matchedPlan
          ? createApprovalBinding(matchedPlan, approvedBy)
          : (() => {
              const directDigest = computeDirectPromoteDigest({
                version,
                target,
                candidateRunId,
                candidateId,
                commit,
                expectedDigest: digest,
              });
              return {
                approvedBy,
                approvedAt: new Date().toISOString(),
                planSha256: flags['plan-sha256'] ?? directDigest,
                commit,
                channel: target,
                versions: { platform: version },
                digest: directDigest,
              };
            })();

        const res = await dispatchVersionPromote(
          {
            version,
            target,
            candidateRunId,
            candidateId,
            commit,
            expectedDigest: digest,
            flow: 'platform',
            repo,
            approval,
          },
          { store: { repoRoot } },
        );

        await emitReleaseActivity(
          RELEASE_ACTIVITY_EVENTS.PROMOTED,
          `Dispatched promotion for ${res.version} to ${res.target} (run #${res.runId})`,
          {
            logger: ctx.platform?.logger,
            references: [
              { kind: 'version', id: res.version, label: res.version },
              { kind: 'ci-run', id: res.runId, label: `Run #${res.runId}`, url: res.runUrl },
            ],
          },
        );

        if (!flags.json) {
          ctx.ui?.sideBox?.({
            title: `Promotion Dispatched — ${res.version} → ${res.target}`,
            sections: [
              {
                header: 'Workflow Run',
                items: [
                  `Workflow: ${res.workflow}`,
                  `Run ID: ${res.runId}`,
                  `URL: ${res.runUrl}`,
                ],
              },
            ],
            status: 'success',
          });
        }

        return res;
      } catch (err) {
        const code = err instanceof ReleaseTrainError ? err.code : 'RELEASE_PROMOTE_FAILED';
        const message = err instanceof Error ? err.message : String(err);
        const hint = 'Verify the candidate run ID, candidate ID, commit SHA, digest, and version with `kb release versions publish --help`, then retry.';
        return { ok: false, error: { code, message, hint } };
      }
    },
  },
});
