/**
 * `kb quotas boost <policyId> [--percent <25> | --amount <value>] [--reason <text>] [--project <id>] [--json]`
 *
 * Calls `POST .../quotas/:policyId/boost`.
 */

import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from './http.js';
import { parseBoostAmountToCanonical } from './units.js';

type BoostFlags = {
  percent: { type: 'string'; description: string };
  amount: { type: 'string'; description: string };
  reason: { type: 'string'; description: string };
  project: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaBoostResponse {
  policyId: string;
  deltaCanonical?: string;
  percent?: number;
  policyRevision?: number;
}

type BoostResult = CommandResult & QuotaBoostResponse;

export const quotasBoost = defineSystemCommand<BoostFlags, BoostResult>({
  name: 'boost',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Grants a temporary quota boost on the Gateway.' },
  description: 'Grant a temporary boost for the current window',
  longDescription:
    'Temporarily increases the effective ceiling of a quota policy for the pinned UTC window ' +
    'without modifying its recurring base limit.',
  category: 'quotas',
  examples: [
    'kb quotas boost pol-123 --percent 25 --reason "release burst"',
    'kb quotas boost pol-123 --amount "$10" --reason "incident recovery"',
    'kb quotas boost pol-123 --percent 25 --project proj-alpha --json',
  ],
  flags: {
    percent: { type: 'string', description: 'Percentage boost for the current window (e.g. 25)' },
    amount: { type: 'string', description: 'Absolute boost amount ($10, 5GiB, 50k, or canonical integer)' },
    reason: { type: 'string', description: 'Audit reason for granting the boost' },
    project: { type: 'string', description: 'Project ID (routes to /api/v1/projects/:projectId/quotas)' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, argv, flags) {
    const policyId = argv[0];
    if (!policyId) {
      failInvalidInput('Policy ID is required.', 'Run `kb quotas boost <policyId> --percent 25`.');
    }
    const hasPercent = flags.percent !== undefined;
    const hasAmount = flags.amount !== undefined;
    if (hasPercent === hasAmount) {
      failInvalidInput(
        'Provide exactly one of --percent or --amount.',
        'Run `kb quotas boost <policyId> --percent 25` or `--amount "$10"`.',
      );
    }

    let percent: number | undefined;
    let deltaCanonical: string | undefined;
    if (hasPercent) {
      const parsed = Number(flags.percent);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        failInvalidInput(
          `Invalid --percent value "${flags.percent}".`,
          'Pass a positive percentage number such as `--percent 25`.',
        );
      }
      percent = parsed;
    } else if (flags.amount !== undefined) {
      try {
        deltaCanonical = parseBoostAmountToCanonical(flags.amount);
      } catch (error) {
        failInvalidInput(
          error instanceof Error ? error.message : String(error),
          'Use a valid amount such as `$10`, `5GiB`, `50k`, or a canonical integer.',
        );
      }
    }

    const body: Record<string, unknown> = {
      ...(percent !== undefined ? { percent } : {}),
      ...(deltaCanonical !== undefined ? { deltaCanonical } : {}),
      ...(flags.reason ? { reason: flags.reason } : {}),
    };

    const client = await createQuotasClient(ctx);
    let data: QuotaBoostResponse;
    try {
      data = await client.request<QuotaBoostResponse>(
        `${scopeBasePath(flags.project)}/${encodeURIComponent(policyId)}/boost`,
        {
          method: 'POST',
          body,
          operation: 'Quota boost',
        },
      );
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const detail = percent !== undefined ? `+${percent}%` : `+${deltaCanonical}`;
      const revSuffix = data.policyRevision !== undefined ? ` (revision ${data.policyRevision})` : '';
      ctx.ui?.write?.(`Boosted policy ${data.policyId ?? policyId} by ${detail}${revSuffix}\n`);
    }

    return data;
  },
});
