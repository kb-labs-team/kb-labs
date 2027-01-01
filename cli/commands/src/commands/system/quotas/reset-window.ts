/**
 * `kb quotas reset-window <policyId> [--project <id>] [--json]`
 *
 * Calls `POST .../quotas/:policyId/reset-window`.
 */

import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from './http.js';

type ResetWindowFlags = {
  project: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaResetWindowResponse {
  policyId: string;
  resetGeneration?: number;
}

type ResetWindowResult = CommandResult & QuotaResetWindowResponse;

export const quotasResetWindow = defineSystemCommand<ResetWindowFlags, ResetWindowResult>({
  name: 'reset-window',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Resets a quota policy window on the Gateway.' },
  description: 'Reset the active accounting window for a quota policy',
  longDescription:
    'Advances resetGeneration for the specified quota policy and clears the active window balance ' +
    'while preserving ledger audit history.',
  category: 'quotas',
  examples: [
    'kb quotas reset-window pol-123',
    'kb quotas reset-window pol-123 --project proj-alpha --json',
  ],
  flags: {
    project: { type: 'string', description: 'Project ID (routes to /api/v1/projects/:projectId/quotas)' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, argv, flags) {
    const policyId = argv[0];
    if (!policyId) {
      failInvalidInput('Policy ID is required.', 'Run `kb quotas reset-window <policyId>`.');
    }

    const client = await createQuotasClient(ctx);
    let data: QuotaResetWindowResponse;
    try {
      data = await client.request<QuotaResetWindowResponse>(
        `${scopeBasePath(flags.project)}/${encodeURIComponent(policyId)}/reset-window`,
        {
          method: 'POST',
          operation: 'Quota window reset',
        },
      );
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const genSuffix = data.resetGeneration !== undefined ? ` (generation ${data.resetGeneration})` : '';
      ctx.ui?.write?.(`Reset window for policy ${data.policyId ?? policyId}${genSuffix}\n`);
    }

    return data;
  },
});
