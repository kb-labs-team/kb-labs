/**
 * GET /settings — Return effective repo-agnostic Release Settings merged from
 * defaults -> `ReleaseConfig` -> `.kb/release/settings.json`, plus non-secret
 * readiness booleans and read-only checks/flows summaries.
 */

import {
  defineHandler,
  findRepoRoot,
  rethrowForRest,
  useConfig,
  type RestInput,
} from '@kb-labs/sdk';
import type { ReleaseSettingsResponse } from '../../contracts/index.js';
import { resolveReliabilityDb } from '../../core/reliability-db.js';
import { hasGitHubAuth, resolveReliabilityRepo } from '../../core/reliability-sync.js';
import { resolveEffectiveReleaseSettings } from '../../core/settings-store.js';
import type { ReleaseConfig } from '../../core/types.js';

export async function buildReleaseSettingsResponse(
  repoRoot: string,
  config: ReleaseConfig | undefined,
): Promise<ReleaseSettingsResponse> {
  const effective = resolveEffectiveReleaseSettings(repoRoot, config);
  const [detectedRepo, githubAuthAvailable] = await Promise.all([
    resolveReliabilityRepo({ repoRoot }),
    hasGitHubAuth(),
  ]);
  const documentDatabaseAvailable = resolveReliabilityDb({ repoRoot }) !== null;

  const checksSummary = (config?.checks ?? []).map((c) => ({
    id: c.id,
    name: c.name ?? c.id,
    ...(c.optional !== undefined ? { optional: c.optional } : {}),
    ...(c.blocking !== undefined ? { blocking: c.blocking } : {}),
    ...(c.disabled !== undefined ? { disabled: c.disabled } : {}),
  }));

  const flowsSummary = Object.entries(config?.flows ?? {}).map(([id, flow]) => ({
    id,
    ...(flow.tagPattern ? { tagPattern: flow.tagPattern } : {}),
    ...(flow.versioningStrategy ? { versioningStrategy: flow.versioningStrategy } : {}),
    checksCount: flow.checks?.length ?? 0,
  }));

  return {
    settings: effective.settings,
    detectedRepo,
    readiness: {
      githubAuthAvailable,
      documentDatabaseAvailable,
    },
    updatedAt: effective.updatedAt,
    checksSummary,
    flowsSummary,
  };
}

export default defineHandler({
  async execute(ctx, _input: RestInput<Record<string, unknown>>): Promise<ReleaseSettingsResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const config = await useConfig<ReleaseConfig>().catch(() => undefined);
      return await buildReleaseSettingsResponse(repoRoot, config);
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
