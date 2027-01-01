/**
 * `kb quotas reconcile [--scope <scopeType>] [--project <id>] [--resource <resource>] [--json]`
 *
 * Calls `POST .../quotas/reconcile`.
 */

import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from './http.js';
import { isQuotaResource, isQuotaScope, QUOTA_RESOURCES, QUOTA_SCOPES } from './units.js';

type ReconcileFlags = {
  scope: { type: 'string'; choices: readonly string[]; description: string };
  project: { type: 'string'; description: string };
  resource: { type: 'string'; choices: readonly string[]; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaReconcileResponse {
  reconciledCount?: number;
  anomalies?: number;
}

type ReconcileResult = CommandResult & QuotaReconcileResponse;

export const quotasReconcile = defineSystemCommand<ReconcileFlags, ReconcileResult>({
  name: 'reconcile',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Reconciles quota balances on the Gateway.' },
  description: 'Reconcile quota balances against durable receipts and live gauges',
  longDescription:
    'Triggers fenced balance reconciliation for the selected scope, project, or adapter resource.',
  category: 'quotas',
  examples: [
    'kb quotas reconcile',
    'kb quotas reconcile --scope project --project proj-alpha --resource storage',
    'kb quotas reconcile --json',
  ],
  flags: {
    scope: { type: 'string', choices: QUOTA_SCOPES, description: 'Limit reconciliation to a scope type' },
    project: { type: 'string', description: 'Project ID (routes to /api/v1/projects/:projectId/quotas/reconcile)' },
    resource: { type: 'string', choices: QUOTA_RESOURCES, description: 'Limit reconciliation to a specific adapter resource' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    if (flags.scope !== undefined && !isQuotaScope(flags.scope)) {
      failInvalidInput(`Invalid quota scope "${flags.scope}".`, `Choose one of: ${QUOTA_SCOPES.join(', ')}.`);
    }
    if (flags.resource !== undefined && !isQuotaResource(flags.resource)) {
      failInvalidInput(`Invalid quota resource "${flags.resource}".`, `Choose one of: ${QUOTA_RESOURCES.join(', ')}.`);
    }

    const body: Record<string, unknown> = {
      ...(flags.scope ? { scopeType: flags.scope } : {}),
      ...(flags.project ? { projectId: flags.project } : {}),
      ...(flags.resource ? { resource: flags.resource } : {}),
    };

    const client = await createQuotasClient(ctx);
    let data: QuotaReconcileResponse;
    try {
      data = await client.request<QuotaReconcileResponse>(`${scopeBasePath(flags.project)}/reconcile`, {
        method: 'POST',
        body,
        operation: 'Quota reconciliation',
      });
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const reconciled = data.reconciledCount ?? 0;
      const anomalies = data.anomalies ?? 0;
      ctx.ui?.write?.(`Reconciled ${reconciled} balance(s) (${anomalies} anomaly(ies))\n`);
    }

    return data;
  },
});
