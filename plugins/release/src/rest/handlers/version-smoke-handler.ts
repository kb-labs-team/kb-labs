/**
 * POST /versions/:version/smoke — Dispatch non-mutating public canary smoke
 * (`release-public-canary.yml`) for a published version.
 */

import { defineHandler, findRepoRoot, type RestInput, rethrowForRest } from '@kb-labs/sdk';
import {
  VersionParamsSchema,
  VersionSmokeRequestSchema,
  type VersionParams,
  type VersionSmokeRequest,
  type VersionSmokeResponse,
} from '../../contracts/index.js';
import {
  assertNoCredentialFields,
  dispatchVersionSmoke,
} from '../../core/train/index.js';

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<unknown, VersionSmokeRequest, VersionParams>,
  ): Promise<VersionSmokeResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const { version } = VersionParamsSchema.parse(input.params ?? {});
      const parsed = VersionSmokeRequestSchema.parse(input.body ?? {});

      return await dispatchVersionSmoke(
        { ...parsed, version },
        { store: { repoRoot } },
      );
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
