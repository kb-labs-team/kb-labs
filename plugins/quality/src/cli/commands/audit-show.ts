import {
  defineCommand,
  toErrorEnvelope,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import {
  QUALITY_ERROR_CODES,
  type AuditResponse,
  type AuditSeverity,
} from '../../contracts/index.js';
import { createExecutionEnv, getQualityAudit } from '../../core/index.js';
import { toCliFailure } from '../../utils/index.js';
import type { AuditShowFlags } from './flags.js';

export default defineCommand<unknown, CLIInput<AuditShowFlags>, AuditResponse>({
  id: 'quality:audit:show',
  description: 'Run kb-devkit meta-audit across unused checks, repository coverage, zone alignment, and CI consistency',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<AuditShowFlags>,
    ): Promise<CommandResult<AuditResponse>> {
      try {
        const env = await createExecutionEnv(ctx);
        const only = input.flags.only
          ? input.flags.only
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const result = await getQualityAudit(env, {
          forceRefresh: Boolean(input.flags.refresh),
          only,
          severity: input.flags.severity as AuditSeverity | undefined,
          strict: Boolean(input.flags.strict),
          noBaseline: Boolean(input.flags['no-baseline']),
          includeBaselined: Boolean(input.flags['include-baselined']),
        });

        if (!input.flags.json) {
          const statusLabel =
            result.status !== 'ready'
              ? result.status.toUpperCase()
              : result.ok
                ? 'CLEAN'
                : 'ISSUES FOUND';
          ctx.ui.sideBox({
            title: 'Quality Audit',
            summary: {
              Status: statusLabel,
              Checks: `${result.summary.detectorsClean}/${result.summary.detectorsTotal} clean`,
              Errors: String(result.summary.errors),
              Warnings: String(result.summary.warnings),
              Info: String(result.summary.info),
              Baselined: String(result.summary.baselined),
              ...(result.reason ? { Reason: result.reason } : {}),
            },
          });
        }

        if (input.flags.strict && result.status !== 'ready') {
          const code =
            result.status === 'unavailable'
              ? QUALITY_ERROR_CODES.PROVIDER_UNAVAILABLE
              : QUALITY_ERROR_CODES.GATE_FAILED;
          return {
            ok: false,
            error: toErrorEnvelope({
              code,
              message:
                result.reason ??
                `Quality audit could not complete in strict mode (status: ${result.status}).`,
              hint:
                result.status === 'unavailable'
                  ? 'Ensure devkit.yaml exists and kb-devkit with audit support is installed.'
                  : 'Inspect kb-devkit audit output and retry.',
              retryable: result.status === 'error',
            }),
          };
        }

        if (
          input.flags.strict &&
          (result.summary.errors > 0 || result.summary.warnings > 0)
        ) {
          const activeFindings = result.findings.filter((f) => !f.baselined);
          return {
            ok: false,
            error: toErrorEnvelope({
              code: QUALITY_ERROR_CODES.GATE_FAILED,
              message: `Quality audit failed in strict mode (${result.summary.errors} error(s), ${result.summary.warnings} warning(s)).`,
              hint: 'Resolve the reported audit findings or rerun without --strict to inspect them as a report.',
              retryable: false,
              details: {
                errors: String(result.summary.errors),
                warnings: String(result.summary.warnings),
              },
              diagnostics: activeFindings.map((f) => ({
                code: f.id,
                severity: f.severity === 'error' ? 'error' : 'warning',
                path: f.file || f.target,
                ...(f.line !== undefined ? { line: f.line } : {}),
                message: f.message,
                hint: f.fix ?? `Inspect ${f.target} (${f.detector}).`,
              })),
            }),
          };
        }

        return result;
      } catch (err) {
        return toCliFailure(
          err,
          'Pass valid --only (dead-checks,uncovered-surface,zone-drift,ci-semantics) and --severity (error|warning|info) flags.',
        );
      }
    },
  },
});
