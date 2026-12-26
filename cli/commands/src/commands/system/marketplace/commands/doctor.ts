import { defineCommand, validationError, handleError, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';

import { get } from '../http.js';
import { resolveCliQueryScope, CliScopeError } from '../scope.js';

interface DoctorFlags { json?: boolean; scope?: string }
interface DoctorInput { flags?: DoctorFlags }

interface DoctorIssue {
  severity: string;
  packageId: string;
  diagnosticCode?: string;
  message: string;
  path?: string;
  remediation?: string;
}

interface DoctorResultData {
  ok: boolean;
  total: number;
  issues: DoctorIssue[];
  provenance: Array<{ packageId: string; source: 'registry' | 'npm'; integrity: string; signatureStatus: 'verified' | 'unsigned' }>;
}

export default defineCommand<unknown, DoctorInput, DoctorResultData>({
  id: 'marketplace:doctor',
  description: 'Diagnose marketplace health',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: DoctorInput): Promise<CommandResult<DoctorResultData>> {
      const flags = (input.flags ?? input) as DoctorFlags;

      let scopeCtx;
      try {
        scopeCtx = await resolveCliQueryScope(ctx.cwd, flags.scope);
      } catch (err) {
        return err instanceof CliScopeError ? validationError(err.message) : handleError(err);
      }

      try {
        const effectiveScope = scopeCtx.scope === 'all' ? 'platform' : scopeCtx.scope;
        const query: Record<string, string> = { scope: effectiveScope };
        if (scopeCtx.projectRoot) { query.projectRoot = scopeCtx.projectRoot; }
        const report = await get<DoctorResultData>('/diagnostics', query);

        if (!flags.json) {
          if (report.issues.length === 0) {
            ctx.ui?.success?.(`All ${report.total} packages healthy (${effectiveScope})`, {
              sections: report.provenance.length > 0 ? [{ header: 'Marketplace provenance', items: report.provenance.map(item => `${item.packageId}: ${item.source}, ${item.signatureStatus}, ${item.integrity}`) }] : [],
            });
          } else {
            const errors = report.issues.filter(i => i.severity === 'error');
            ctx.ui?.warn?.(`Marketplace Doctor (${effectiveScope})`, {
              sections: [
                { header: 'Summary', items: [`Total: ${report.total}`, `Issues: ${report.issues.length}`, `Errors: ${errors.length}`] },
                { header: 'Issues', items: report.issues.map(i => `${i.severity === 'error' ? '❌' : '⚠'} ${i.packageId}${i.diagnosticCode ? ` [${i.diagnosticCode}]` : ''}: ${i.message}`) },
                ...(report.provenance.length > 0 ? [{ header: 'Marketplace provenance', items: report.provenance.map(item => `${item.packageId}: ${item.source}, ${item.signatureStatus}, ${item.integrity}`) }] : []),
              ],
            });
          }
        }

        return report.ok ? report : {
          ok: false,
          error: {
            code: 'KB_RUNTIME_COMMAND_FAILED',
            message: 'Marketplace doctor found issues',
            hint: "Run `kb marketplace doctor --help` to review its inputs and recovery steps, then retry.",
            diagnostics: report.issues.map((issue) => ({
              code: issue.diagnosticCode ?? 'KB_MARKETPLACE_DIAGNOSTIC',
              severity: issue.severity === 'error' ? 'error' as const : 'warning' as const,
              path: issue.path ?? issue.packageId,
              message: issue.message,
              ...(issue.remediation ? { hint: issue.remediation } : {}),
            })),
          },
        };
      } catch (err) {
        return handleError(err);
      }
    },
  },
});
