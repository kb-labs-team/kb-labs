/**
 * `kb quotas set --metric <metric> --limit <value> --window <window> [...]`
 *
 * Parses human dual-unit limits (`$25`, `25`, `10GiB`, `250k`, or exact canonical
 * nano/bytes/count) and calls `POST /api/v1/admin/quotas` or
 * `POST /api/v1/projects/:projectId/quotas`.
 */

import type { QuotaMode, QuotaPolicyRecord, QuotaUnpricedModelPolicy } from '@kb-labs/core-platform';
import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from './http.js';
import {
  formatDualUnit,
  isQuotaMetric,
  isQuotaScope,
  isQuotaWindow,
  parseLimitToCanonical,
  parseThresholds,
  parseUsdFallbackRate,
  QUOTA_METRIC_CATALOG,
  QUOTA_SCOPES,
  QUOTA_WINDOWS,
} from './units.js';

type SetFlags = {
  metric: { type: 'string'; required: true; description: string };
  limit: { type: 'string'; required: true; description: string };
  window: { type: 'string'; required: true; choices: readonly string[]; description: string };
  mode: { type: 'string'; choices: readonly string[]; default: string; description: string };
  scope: { type: 'string'; choices: readonly string[]; description: string };
  'scope-id': { type: 'string'; description: string };
  project: { type: 'string'; description: string };
  thresholds: { type: 'string'; description: string };
  unpriced: { type: 'string'; choices: readonly string[]; description: string };
  'max-fallback-rate': { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaPolicyResponse {
  policy: QuotaPolicyRecord;
  policyRevision?: number;
}

type SetResult = CommandResult & QuotaPolicyResponse;

export const quotasSet = defineSystemCommand<SetFlags, SetResult>({
  name: 'set',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Mutates quota policies on the Gateway.' },
  description: 'Create or update a quota policy',
  longDescription:
    'Creates or updates a quota policy using human dual-unit limits ($25, 25, 10GiB, 250k) ' +
    'or exact canonical nano_usd/bytes/count integers. Use --project to target a project route.',
  category: 'quotas',
  examples: [
    'kb quotas set --metric ai.cost_nano_usd --limit "$25" --window day --mode hard',
    'kb quotas set --metric storage.stored_bytes --limit 10GiB --window gauge --project proj-alpha',
    'kb quotas set --metric vectorStore.stored_vectors --limit 250k --window gauge --thresholds 50,80,100 --json',
  ],
  flags: {
    metric: { type: 'string', required: true, description: 'Canonical quota metric ID (e.g. ai.cost_nano_usd, storage.stored_bytes)' },
    limit: { type: 'string', required: true, description: 'Limit in human units ($25, 10GiB, 250k) or canonical nano/bytes/count' },
    window: { type: 'string', required: true, choices: QUOTA_WINDOWS, description: 'UTC accounting window' },
    mode: { type: 'string', choices: ['hard', 'warn'], default: 'hard', description: 'Enforcement mode: hard or warn' },
    scope: { type: 'string', choices: QUOTA_SCOPES, description: 'Target scope type' },
    'scope-id': { type: 'string', description: 'Target scope entity ID (user, automation, app, project, etc.)' },
    project: { type: 'string', description: 'Project ID (routes to /api/v1/projects/:projectId/quotas)' },
    thresholds: { type: 'string', description: 'Comma-separated alert percentages (e.g. 50,80,100)' },
    unpriced: { type: 'string', choices: ['deny', 'configured_max_rate'], description: 'Unpriced model policy' },
    'max-fallback-rate': { type: 'string', description: 'Max fallback rate in USD per 1M tokens when --unpriced=configured_max_rate' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    if (!isQuotaMetric(flags.metric)) {
      failInvalidInput(
        `Unknown quota metric "${flags.metric}".`,
        'Run `kb quotas set --help` and supply a canonical ADR-0076 metric ID.',
      );
    }
    const metric = flags.metric;

    if (!isQuotaWindow(flags.window)) {
      failInvalidInput(
        `Invalid quota window "${flags.window}".`,
        `Choose one of: ${QUOTA_WINDOWS.join(', ')}.`,
      );
    }
    const window = flags.window;

    const mode: QuotaMode = flags.mode === 'warn' ? 'warn' : 'hard';
    if (flags.scope !== undefined && !isQuotaScope(flags.scope)) {
      failInvalidInput(
        `Invalid quota scope "${flags.scope}".`,
        `Choose one of: ${QUOTA_SCOPES.join(', ')}.`,
      );
    }

    let limitCanonical: string;
    let thresholdsPct: number[] | undefined;
    let maxFallbackRatePer1MUsd: string | undefined;
    try {
      limitCanonical = parseLimitToCanonical(flags.limit, metric);
      thresholdsPct = parseThresholds(flags.thresholds);
      if (flags['max-fallback-rate'] !== undefined) {
        maxFallbackRatePer1MUsd = parseUsdFallbackRate(flags['max-fallback-rate']);
      }
    } catch (error) {
      failInvalidInput(
        error instanceof Error ? error.message : String(error),
        'Provide a valid human unit ($25, 10GiB, 250k) or exact canonical integer and retry.',
      );
    }

    const unpricedModelPolicy = flags.unpriced as QuotaUnpricedModelPolicy | undefined;
    if (unpricedModelPolicy === 'configured_max_rate' && maxFallbackRatePer1MUsd === undefined) {
      failInvalidInput(
        '--max-fallback-rate is required when --unpriced=configured_max_rate.',
        'Pass `--max-fallback-rate <usd>` (for example `--max-fallback-rate 15`).',
      );
    }

    const resource = QUOTA_METRIC_CATALOG[metric].resource;
    const body: Record<string, unknown> = {
      resource,
      metric,
      window,
      mode,
      limitCanonical,
      ...(flags.scope ? { scopeType: flags.scope } : {}),
      ...(flags['scope-id'] ? { scopeId: flags['scope-id'] } : {}),
      ...(flags.project ? { projectId: flags.project } : {}),
      ...(thresholdsPct !== undefined ? { thresholdsPct } : {}),
      ...(unpricedModelPolicy !== undefined ? { unpricedModelPolicy } : {}),
      ...(maxFallbackRatePer1MUsd !== undefined ? { maxFallbackRatePer1MUsd } : {}),
    };

    const client = await createQuotasClient(ctx);
    let data: QuotaPolicyResponse;
    try {
      data = await client.request<QuotaPolicyResponse>(scopeBasePath(flags.project), {
        method: 'POST',
        body,
        operation: 'Quota policy update',
      });
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const policy = data.policy;
      const scopeLabel = policy.scopeId ? `${policy.scopeType}:${policy.scopeId}` : policy.scopeType;
      const revSuffix = data.policyRevision !== undefined ? ` (revision ${data.policyRevision})` : '';
      ctx.ui?.write?.(
        `Set ${policy.policyId} [${scopeLabel}] ${policy.metric} (${policy.window}, ${policy.mode}): ${formatDualUnit(policy.limitCanonical, policy.metric)}${revSuffix}\n`,
      );
    }

    return data;
  },
});
