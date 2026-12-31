import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type { AuditResponse, AuditSeverity } from '../../contracts/index.js';
import { createExecutionEnv, getQualityAudit } from '../../core/index.js';

interface AuditQuery {
  refresh?: string | boolean;
  only?: string;
  severity?: string;
  includeBaselined?: string | boolean;
}

function isTruthyFlag(val: string | boolean | undefined): boolean {
  return val === true || val === 'true' || val === '1';
}

export default defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<AuditQuery>,
  ): Promise<AuditResponse> {
    try {
      ctx.caller.requirePermission('access');
      const env = await createExecutionEnv(ctx);
      const q = input?.query;
      const forceRefresh = isTruthyFlag(q?.refresh);
      const includeBaselined = isTruthyFlag(q?.includeBaselined);
      const only =
        typeof q?.only === 'string' && q.only.trim()
          ? q.only
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const severity =
        typeof q?.severity === 'string' && q.severity.trim()
          ? (q.severity.trim() as AuditSeverity)
          : undefined;

      // Security: never forward arbitrary filesystem baseline paths from REST query params.
      return await getQualityAudit(env, {
        forceRefresh,
        only,
        severity,
        includeBaselined,
      });
    } catch (err) {
      rethrowForRest(err);
    }
  },
});
