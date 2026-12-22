/**
 * `kb release train changelog show` — generate deterministic train changelog with
 * Breaking Changes, Compatibility Matrix, and frozen `changelogSha256`.
 */

import {
  defineCommand,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
  useLLM,
} from '@kb-labs/sdk';
import {
  ReleaseTrainError,
  generateTrainChangelog,
  loadTrainManifest,
  type TrainChangelogOutput,
} from '../../../core/train/index.js';
import { findRepoRoot } from '../../../shared/utils';
import { collectBreakingOverrides, formatTrainError } from './helpers.js';

export interface TrainChangelogFlags {
  plan: string;
  from?: string;
  to?: string;
  template?: string;
  locale?: 'en' | 'ru';
  'use-llm'?: boolean;
  breaking?: string | string[];
  'non-breaking'?: string | string[];
  json?: boolean;
}

export default defineCommand({
  id: 'release:train:changelog',
  description: 'Generate deterministic changelog and compatibility matrix for a release train',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<TrainChangelogFlags>): Promise<CommandResult<TrainChangelogOutput | unknown>> {
      const { flags } = input;
      const cwd = ctx.cwd || process.cwd();
      const repoRoot = await findRepoRoot(cwd);

      try {
        const plan = loadTrainManifest(repoRoot, flags.plan);
        if (!plan) {
          throw new ReleaseTrainError('TRAIN_NOT_FOUND', `Release train "${flags.plan}" not found.`);
        }
        const breakingChanges = collectBreakingOverrides(flags.breaking, flags['non-breaking']);
        const llm = flags['use-llm'] ? useLLM() : undefined;

        const result = await generateTrainChangelog({
          plan,
          repoRoot,
          from: flags.from,
          to: flags.to,
          template: flags.template,
          locale: flags.locale,
          useLlm: flags['use-llm'],
          llm: llm ?? undefined,
          logger: ctx.platform?.logger,
          breakingChanges: breakingChanges.length > 0 ? breakingChanges : undefined,
        });

        if (flags.json) {
          return result;
        }

        ctx.ui?.write?.(`${result.markdown}\n`);
        ctx.ui?.sideBox?.({
          title: `Release Train Changelog — ${result.trainId}`,
          sections: [
            {
              items: [
                `Range: ${result.range.from}..${result.range.to}`,
                `Upgrade class: ${result.compatibilityMatrix.upgradeClass}`,
                `LLM used: ${result.usedLlm ? 'yes' : 'no'}`,
                `Changelog SHA-256: ${result.changelogSha256}`,
              ],
            },
          ],
          status: 'success',
        });

        return result;
      } catch (err) {
        return { ok: false, error: formatTrainError(err) };
      }
    },
  },
});
