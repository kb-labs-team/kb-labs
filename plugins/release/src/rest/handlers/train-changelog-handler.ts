/**
 * GET /trains/:id/changelog — Deterministic train changelog & compatibility matrix.
 */

import { defineHandler, findRepoRoot, type RestInput, useLLM, rethrowForRest } from '@kb-labs/sdk';
import type {
  BreakingChangeOverride,
  TrainChangelogQuery,
  TrainChangelogResponse,
  TrainIdParams,
} from '../../contracts/index.js';
import {
  ReleaseTrainError,
  generateTrainChangelog,
  loadTrainManifest,
  parseBreakingFlag,
} from '../../core/train/index.js';

function parseBreakingQueryOverrides(query: Record<string, unknown> | undefined): BreakingChangeOverride[] {
  if (!query) {
    return [];
  }
  const overrides: BreakingChangeOverride[] = [];

  if (Array.isArray(query.breakingChanges)) {
    overrides.push(...(query.breakingChanges as BreakingChangeOverride[]));
  }
  const rawBreaking = query.breaking;
  if (typeof rawBreaking === 'string' && rawBreaking.trim()) {
    overrides.push(parseBreakingFlag(rawBreaking));
  } else if (Array.isArray(rawBreaking)) {
    for (const item of rawBreaking) {
      if (typeof item === 'string' && item.trim()) {
        overrides.push(parseBreakingFlag(item));
      }
    }
  }
  const rawNonBreaking = query.nonBreaking;
  if (typeof rawNonBreaking === 'string' && rawNonBreaking.trim()) {
    overrides.push({ target: rawNonBreaking.trim(), breaking: false });
  } else if (Array.isArray(rawNonBreaking)) {
    for (const item of rawNonBreaking) {
      if (typeof item === 'string' && item.trim()) {
        overrides.push({ target: item.trim(), breaking: false });
      }
    }
  }

  return overrides;
}

export default defineHandler({
  async execute(
    ctx,
    input: RestInput<TrainChangelogQuery & Record<string, unknown>, unknown, TrainIdParams>,
  ): Promise<TrainChangelogResponse> {
    try {
      const cwd = ctx.cwd ?? process.cwd();
      const repoRoot = await findRepoRoot(cwd);
      const trainId = input.params?.id;
      if (!trainId) {
        throw new ReleaseTrainError('TRAIN_ID_REQUIRED', 'Train ID parameter is required.');
      }
      const plan = loadTrainManifest(repoRoot, trainId);
      if (!plan) {
        throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${trainId}" not found.`);
      }

      const breakingChanges = parseBreakingQueryOverrides(input.query);
      const useLlm = input.query?.useLlm === true;
      const llm = useLlm ? useLLM() : undefined;

      return await generateTrainChangelog({
        plan,
        repoRoot,
        from: input.query?.from,
        to: input.query?.to,
        template: input.query?.template,
        locale: input.query?.locale,
        useLlm,
        llm: llm ?? undefined,
        logger: ctx.platform?.logger,
        breakingChanges: breakingChanges.length > 0 ? breakingChanges : undefined,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
