/**
 * PUT /settings — Validate and persist credential-free Release Settings to
 * `.kb/release/settings.json` and return the updated effective response.
 */

import {
  defineHandler,
  findRepoRoot,
  rethrowForRest,
  useConfig,
  type RestInput,
} from '@kb-labs/sdk';
import {
  ReleaseSettingsSchema,
  type ReleaseSettingsResponse,
} from '../../contracts/index.js';
import { saveReleaseSettingsOverrides } from '../../core/settings-store.js';
import { assertNoCredentialFields } from '../../core/train/index.js';
import type { ReleaseConfig } from '../../core/types.js';
import { buildReleaseSettingsResponse } from './settings-get-handler.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, unknown>): Promise<ReleaseSettingsResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const validated = ReleaseSettingsSchema.parse(input.body ?? {});
      saveReleaseSettingsOverrides(repoRoot, validated);
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      return await buildReleaseSettingsResponse(repoRoot, config);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
