/**
 * `kb quotas list [--scope <scopeType>] [--project <id>] [--json]`
 *
 * Calls `GET /api/v1/admin/quotas` or `GET /api/v1/projects/:projectId/quotas`.
 */

import type { QuotaPolicyRecord } from '@kb-labs/core-platform';
import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, rethrowQuotasError, scopeBasePath } from './http.js';
import { formatDualUnit, QUOTA_SCOPES } from './units.js';

type ListFlags = {
  scope: { type: 'string'; choices: readonly string[]; description: string };
  project: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaListResponse {
  policies: QuotaPolicyRecord[];
  policyRevision?: number;
}

type ListResult = CommandResult & QuotaListResponse;

export const quotasList = defineSystemCommand<ListFlags, ListResult>({
  name: 'list',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Requires a running Gateway for quota listing.' },
  description: 'List configured quota policies',
  longDescription:
    'Lists active quota policies for the installation/tenant (GET /api/v1/admin/quotas) ' +
    'or for a specific project (GET /api/v1/projects/:projectId/quotas).',
  category: 'quotas',
  examples: [
    'kb quotas list',
    'kb quotas list --scope tenant',
    'kb quotas list --project proj-alpha --json',
  ],
  flags: {
    scope: {
      type: 'string',
      choices: QUOTA_SCOPES,
      description: 'Filter policies by scope type',
    },
    project: { type: 'string', description: 'List policies for this project ID' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const client = await createQuotasClient(ctx);
    const basePath = scopeBasePath(flags.project);
    const qs = flags.scope ? `?scopeType=${encodeURIComponent(flags.scope)}` : '';
    let data: QuotaListResponse;
    try {
      data = await client.request<QuotaListResponse>(`${basePath}${qs}`, {
        operation: 'Quota policy listing',
      });
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have `quotas:read` permission and retry `kb quotas list`.');
    }

    const policies = data.policies ?? [];
    if (!flags.json) {
      if (policies.length === 0) {
        ctx.ui?.write?.('No quota policies configured.\n');
      } else {
        const rows = policies.map((policy) => ({
          id: policy.policyId,
          scope: policy.scopeId ? `${policy.scopeType}:${policy.scopeId}` : policy.scopeType,
          metric: policy.metric,
          window: policy.window,
          mode: policy.mode,
          limit: formatDualUnit(policy.limitCanonical, policy.metric),
          thresholds: policy.thresholdsPct.join(','),
        }));
        const idW = Math.max(2, ...rows.map((r) => r.id.length));
        const scopeW = Math.max(5, ...rows.map((r) => r.scope.length));
        const metricW = Math.max(6, ...rows.map((r) => r.metric.length));
        const windowW = Math.max(6, ...rows.map((r) => r.window.length));
        const modeW = Math.max(4, ...rows.map((r) => r.mode.length));
        const limitW = Math.max(5, ...rows.map((r) => r.limit.length));

        ctx.ui?.write?.(
          `${'ID'.padEnd(idW)}  ${'SCOPE'.padEnd(scopeW)}  ${'METRIC'.padEnd(metricW)}  ${'WINDOW'.padEnd(windowW)}  ${'MODE'.padEnd(modeW)}  ${'LIMIT'.padEnd(limitW)}  THRESHOLDS\n`,
        );
        ctx.ui?.write?.(
          `${'─'.repeat(idW)}  ${'─'.repeat(scopeW)}  ${'─'.repeat(metricW)}  ${'─'.repeat(windowW)}  ${'─'.repeat(modeW)}  ${'─'.repeat(limitW)}  ──────────\n`,
        );
        for (const r of rows) {
          ctx.ui?.write?.(
            `${r.id.padEnd(idW)}  ${r.scope.padEnd(scopeW)}  ${r.metric.padEnd(metricW)}  ${r.window.padEnd(windowW)}  ${r.mode.padEnd(modeW)}  ${r.limit.padEnd(limitW)}  ${r.thresholds}\n`,
          );
        }
        const revSuffix = data.policyRevision !== undefined ? ` (revision ${data.policyRevision})` : '';
        ctx.ui?.write?.(`\n${policies.length} policy(ies)${revSuffix}\n`);
      }
    }

    return data;
  },
});
