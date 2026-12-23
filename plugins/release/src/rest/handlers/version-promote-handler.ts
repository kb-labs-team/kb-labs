/**
 * POST /versions/:version/promote — Approval-bound promotion dispatch
 * (`release-deliver-candidate.yml`). Rejects credentials and missing/invalid approvals.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  VersionParamsSchema,
  VersionPromoteRequestSchema,
  type VersionParams,
  type VersionPromoteRequest,
  type VersionPromoteResponse,
} from '../../contracts/index.js';
import {
  ReleaseTrainError,
  assertNoCredentialFields,
  dispatchVersionPromote,
} from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, VersionPromoteRequest, VersionParams>,
  ): Promise<VersionPromoteResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const { version } = VersionParamsSchema.parse(input.params ?? {});
      const rawBody = (input.body ?? {}) as Record<string, unknown>;
      if (!rawBody['approval']) {
        throw new ReleaseTrainError(
          'RELEASE_APPROVAL_REQUIRED',
          'Explicit human approval is required to promote a release version.',
        );
      }
      const parsed = VersionPromoteRequestSchema.parse(rawBody);

      return await dispatchVersionPromote(
        { ...parsed, version },
        { store: { repoRoot } },
      );
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
