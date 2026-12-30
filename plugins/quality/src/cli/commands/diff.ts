import {
  defineCommand,
  toErrorEnvelope,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { QUALITY_ERROR_CODES, type QualityDiffResponse } from '../../contracts/index.js';
import { createExecutionEnv, evaluateQualityDiff } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { DiffFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<DiffFlags>, QualityDiffResponse>({
  id: 'quality:diff',
  description: 'Verify current branch diff and untracked files against budgets, diff guards, zones, and debt ceilings',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<DiffFlags>,
    ): Promise<CommandResult<QualityDiffResponse>> {
      try {
        const env = await createExecutionEnv(ctx);
        const result = await evaluateQualityDiff(env, {
          baseRef: input.flags.base,
          stagedOnly: Boolean(input.flags.staged),
          strict: Boolean(input.flags.strict),
        });

        if (result.passed) {
          if (!input.flags.json) {
            ctx.ui.success(
              `Quality diff passed (${result.changedFilesChecked} file(s) checked against ${result.baseRef}${result.warnings.length > 0 ? `, ${result.warnings.length} warning(s)` : ''}).`,
            );
          }
          return result;
        }

        if (!input.flags.json) {
          ctx.ui.warn(
            `Quality diff failed with ${result.breaches.length} breach(es) against ${result.baseRef}.`,
          );
        }

        return {
          ok: false,
          error: toErrorEnvelope({
            code: QUALITY_ERROR_CODES.GATE_FAILED,
            message: `Quality diff gate failed with ${result.breaches.length} breach(es) against ${result.baseRef}.`,
            hint: 'Resolve the reported diagnostics or decompose oversized files, then rerun `kb quality diff`.',
            retryable: false,
            details: {
              breachedCount: String(result.breaches.length),
              diffBase: result.baseRef,
            },
            diagnostics: result.breaches.map((b) => ({
              code: b.code,
              severity: b.severity,
              path: b.path,
              ...(b.line !== undefined ? { line: b.line } : {}),
              message: b.message,
              hint: b.hint,
            })),
          }),
        };
      } catch (err) {
        return toCliFailure(err, 'Run `kb quality diff` inside a Git repository with a valid `--base` ref.');
      }
    },
  },
});
