/**
 * `kb quotas unset <policyId> [--project <id>] [--json]`
 *
 * Calls `DELETE .../quotas/:policyId`.
 */

import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from './http.js';

type UnsetFlags = {
  project: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

export interface QuotaUnsetResponse {
  deleted: boolean;
  policyId: string;
  policyRevision?: number;
}

type UnsetResult = CommandResult & QuotaUnsetResponse;

export const quotasUnset = defineSystemCommand<UnsetFlags, UnsetResult>({
  name: 'unset',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Deletes a quota policy on the Gateway.' },
  description: 'Remove a quota policy',
  longDescription: 'Archives/removes a quota policy by ID.',
  category: 'quotas',
  examples: [
    'kb quotas unset pol-123',
    'kb quotas unset pol-123 --project proj-alpha --json',
  ],
  flags: {
    project: { type: 'string', description: 'Project ID (routes to /api/v1/projects/:projectId/quotas)' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, argv, flags) {
    const policyId = argv[0];
    if (!policyId) {
      failInvalidInput('Policy ID is required.', 'Run `kb quotas unset <policyId>`.');
    }

    const client = await createQuotasClient(ctx);
    let data: QuotaUnsetResponse;
    try {
      data = await client.request<QuotaUnsetResponse>(
        `${scopeBasePath(flags.project)}/${encodeURIComponent(policyId)}`,
        {
          method: 'DELETE',
          operation: 'Quota policy removal',
          emptySuccessFallback: { deleted: true, policyId },
        },
      );
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Ensure you have an interactive session with `quotas:write` permission.');
    }

    if (!flags.json) {
      const revSuffix = data.policyRevision !== undefined ? ` (revision ${data.policyRevision})` : '';
      ctx.ui?.write?.(`Removed quota policy ${data.policyId ?? policyId}${revSuffix}\n`);
    }

    return data;
  },
});
