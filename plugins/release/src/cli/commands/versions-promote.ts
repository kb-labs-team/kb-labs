/**
 * `kb release versions publish` — approval-bound promotion dispatch
 * (`release-deliver-candidate.yml`).
 */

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

        const approvedBy = flags['approved-by'].trim();
        const matchedPlan = flags['plan-sha256']
          ? findMatchingTrainPlan(repoRoot, flags['plan-sha256'])
          : null;
        const approval = matchedPlan
          ? createApprovalBinding(matchedPlan, approvedBy)
          : (() => {
              const directDigest = computeDirectPromoteDigest({
                version: flags.version,
                target: flags.target,
                candidateRunId: flags['candidate-run-id'],
                candidateId: flags['candidate-id'],
                commit: flags.commit,
                expectedDigest: flags.digest,
              });
              return {
                approvedBy,
                approvedAt: new Date().toISOString(),
                planSha256: flags['plan-sha256'] ?? directDigest,
                commit: flags.commit,
                channel: flags.target,
                versions: { platform: flags.version },
                digest: directDigest,
              };
            })();

        const res = await dispatchVersionPromote(
          {
            version: flags.version,
            target: flags.target,
            candidateRunId: flags['candidate-run-id'],
            candidateId: flags['candidate-id'],
            commit: flags.commit,
            expectedDigest: flags.digest,
            flow: 'platform',
            repo: flags.repo,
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
