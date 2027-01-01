/**
 * `kb quotas status [--project <id>] [--json]`
 *
 * Read-only caller quota status view (ADR-0075 Rev 10).
 * Calls `GET /api/v1/account/quotas` (or `?projectId=<id>` when `--project` is passed)
 * and renders calm dual-unit `Settled · Reserved · Available` bars with UTC reset time.
 */

import type { CallerQuotaStatus, CallerQuotaStatusItem } from '@kb-labs/core-platform';
import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, rethrowQuotasError } from './http.js';
import { formatCompactUnit, formatDualUnit } from './units.js';

type StatusFlags = {
  project: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

type StatusResult = CommandResult & CallerQuotaStatus;

function formatStatusItem(item: CallerQuotaStatusItem): string {
  const settled = formatCompactUnit(item.settled, item.metric);
  const held = formatCompactUnit(item.held, item.metric);
  const available = formatCompactUnit(item.available, item.metric);
  const limit = formatDualUnit(item.effectiveLimit, item.metric);
  const extras: string[] = [];
  if (item.providerMismatchDebt !== '0') {
    extras.push(`Debt ${formatCompactUnit(item.providerMismatchDebt, item.metric)}`);
  }
  if (item.policyOverage !== '0') {
    extras.push(`Overage ${formatCompactUnit(item.policyOverage, item.metric)}`);
  }
  const extraText = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
  return [
    `${item.metric} (${item.scopeType}/${item.window}, ${item.mode}) — limit ${limit}`,
    `  Settled ${settled} · Reserved ${held} · Available ${available} (${item.percentUsed}%)${extraText} · resets ${item.resetsAt}`,
  ].join('\n');
}

export const quotasStatus = defineSystemCommand<StatusFlags, StatusResult>({
  name: 'status',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Requires a running Gateway for quota status.' },
  description: 'Show current quota usage and available headroom',
  longDescription:
    'Displays your effective quota status with dual-unit limits, Settled · Reserved · Available breakdown, ' +
    'and UTC window reset time. Uses qualitative parentHealth for ancestor pools you do not administer.',
  category: 'quotas',
  examples: [
    'kb quotas status',
    'kb quotas status --project proj-alpha',
    'kb quotas status --json',
  ],
  flags: {
    project: { type: 'string', description: 'Optional project ID to include project-scoped quota status' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const client = await createQuotasClient(ctx);
    const qs = flags.project ? `?projectId=${encodeURIComponent(flags.project)}` : '';
    let data: CallerQuotaStatus;
    try {
      data = await client.request<CallerQuotaStatus>(`/api/v1/account/quotas${qs}`, {
        operation: 'Quota status lookup',
      });
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check Gateway connectivity and authentication (`kb auth status`), then retry.');
    }

    if (!flags.json) {
      if (data.volatileKvWarning) {
        ctx.ui?.write?.('Warning: burst rate limiter is running on volatile KV storage.\n');
      }
      if (data.items.length === 0) {
        ctx.ui?.write?.('No quota limits configured (unlimited).\n');
      } else {
        ctx.ui?.write?.(`${data.items.map(formatStatusItem).join('\n')}\n`);
      }
      if (data.parentHealth !== 'healthy') {
        ctx.ui?.write?.(`Parent pool health: ${data.parentHealth}\n`);
      }
    }

    return data;
  },
});
