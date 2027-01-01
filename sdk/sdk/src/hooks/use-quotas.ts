/**
 * @module @kb-labs/sdk/hooks/use-quotas
 *
 * Read-only caller quota status hook (ADR-0075 Rev 10).
 * Gracefully returns `null` when the current host/runtime does not provide `platform.quotas`,
 * never throws on absence, and creates zero reservations.
 */

import type { CallerQuotaStatus, IQuotasClient, QuotaResource } from '@kb-labs/core-platform';
import { usePlatform } from '@kb-labs/shared-command-kit';

export interface UseQuotasClient {
  getStatus(opts?: {
    resource?: QuotaResource | (string & {});
    projectId?: string;
  }): Promise<CallerQuotaStatus | null>;
}

function getPlatformQuotasClient(): IQuotasClient | undefined {
  const platform = usePlatform() as { quotas?: unknown } | undefined;
  const candidate = platform?.quotas;
  if (
    candidate &&
    typeof candidate === 'object' &&
    'getStatus' in candidate &&
    typeof (candidate as { getStatus?: unknown }).getStatus === 'function'
  ) {
    return candidate as IQuotasClient;
  }
  return undefined;
}

/**
 * Access the read-only caller quota status client bound to this execution.
 * Returns a facade whose `getStatus()` resolves to `null` when `platform.quotas`
 * is not configured on the host.
 */
export function useQuotas(): UseQuotasClient {
  return {
    async getStatus(opts?: {
      resource?: QuotaResource | (string & {});
      projectId?: string;
    }): Promise<CallerQuotaStatus | null> {
      const client = getPlatformQuotasClient();
      if (!client) {
        return null;
      }
      return client.getStatus(opts as Parameters<IQuotasClient['getStatus']>[0]);
    },
  };
}
