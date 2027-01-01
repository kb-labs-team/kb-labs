/**
 * @module @kb-labs/core-ipc/proxy
 * Read-only IPC proxy for `IQuotasClient` (ADR-0075 Rev 10).
 *
 * Exposes `getStatus(opts?)` over IPC backed by the host's
 * `QuotaGovernanceEngine.getCallerStatus(...)`. Never creates reservations
 * or mutates quota state.
 */

import type {
  CallerQuotaStatus,
  IQuotasClient,
  QuotaResource,
} from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport.js';
import { RemoteAdapter } from './remote-adapter.js';

/**
 * Read-only IPC proxy for querying caller quota status.
 */
export class QuotasHostProxy
  extends RemoteAdapter<IQuotasClient, 'getStatus'>
  implements IQuotasClient
{
  constructor(transport: ITransport) {
    super('quotas', transport);
  }

  /**
   * Read caller quota status from the host (read-only, creates 0 reservations).
   */
  async getStatus(opts?: {
    resource?: QuotaResource;
    projectId?: string;
  }): Promise<CallerQuotaStatus> {
    return (await this.callRemote(
      'getStatus',
      opts ? [opts] : [],
    )) as CallerQuotaStatus;
  }
}

/**
 * Create a read-only quotas IPC proxy.
 */
export function createQuotasHostProxy(transport: ITransport): QuotasHostProxy {
  return new QuotasHostProxy(transport);
}
