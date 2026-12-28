/**
 * POST /settings/discover-workflows — List GitHub Actions workflows for the
 * explicit, configured, or auto-detected repository and suggest mappings.
 */

import {
  defineHandler,
  findRepoRoot,
  rethrowForRest,
  useConfig,
  type RestInput,
} from '@kb-labs/sdk';
import {
  DiscoverWorkflowsRequestSchema,
  type DiscoverWorkflowsResponse,
} from '../../contracts/index.js';
import {
  discoverGitHubWorkflows,
  resolveReliabilityRepo,
} from '../../core/reliability-sync.js';
import {
  resolveEffectiveReleaseSettings,
  toReleaseConfigOverlay,
} from '../../core/settings-store.js';
import { assertNoCredentialFields } from '../../core/train/index.js';
import type { ReleaseConfig } from '../../core/types.js';

export default defineHandler({
  async execute(ctx, input: RestInput<unknown, unknown>): Promise<DiscoverWorkflowsResponse> {
    try {
      assertNoCredentialFields(input.body);
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const body = DiscoverWorkflowsRequestSchema.parse(input.body ?? {});
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      const effective = resolveEffectiveReleaseSettings(repoRoot, config);
      const effectiveConfig = toReleaseConfigOverlay(effective.settings, config);

      const repo = await resolveReliabilityRepo({
        repoRoot,
        explicitRepo: body.repo,
        config: effectiveConfig,
      });
      if (!repo) {
        throw new Error('No GitHub repository configured or detected from git origin.');
      }

      return await discoverGitHubWorkflows({ repo });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
