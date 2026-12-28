import type { BaseDocument, IDocumentDatabase, IDocumentTransaction } from '@kb-labs/sdk';
import { COLLECTIONS } from '../contracts/models.js';

export const OPS_DOMAIN_EVENTS = {
  INCIDENT_OPENED: 'ops.incident.opened',
  INCIDENT_ESCALATED: 'ops.incident.escalated',
  INCIDENT_RESOLVED: 'ops.incident.resolved',
  CHECK_PASSED: 'ops.check.passed',
} as const;

export type OpsDomainEventType =
  (typeof OPS_DOMAIN_EVENTS)[keyof typeof OPS_DOMAIN_EVENTS];

export interface OpsDomainEventEnvelope {
  type: OpsDomainEventType;
  version: 1;
  requestKey: string;
  subject?: string;
  data: Record<string, unknown>;
}

export interface OpsOutboxEntry extends BaseDocument {
  requestKey: string;
  type: OpsDomainEventType;
  version: 1;
  subject?: string;
  data: Record<string, unknown>;
  status: 'pending' | 'acknowledged';
  attempts: number;
  lastError?: string;
  acknowledgedAt?: string;
}

export interface EnqueueOpsDomainEventInput {
  requestKey: string;
  type: OpsDomainEventType;
  version?: 1;
  subject?: string;
  data: Record<string, unknown>;
}

export type OpsDomainEventPublisher = (
  event: OpsDomainEventEnvelope,
) => Promise<{ status?: string } | unknown>;

export interface FlushOpsEventOutboxOptions {
  limit?: number;
  now?: Date;
}

export interface FlushOpsEventOutboxResult {
  processed: number;
  acknowledged: number;
  duplicates: number;
  failed: number;
}

type OutboxWriter = Pick<IDocumentTransaction, 'find' | 'insertOne'>;

/**
 * Enqueue a durable domain event obligation in the caller's transaction
 * (or directly against `IDocumentDatabase`). Idempotent on `requestKey`.
 */
export async function enqueueOpsDomainEvent(
  txOrDocs: OutboxWriter | IDocumentDatabase,
  entry: EnqueueOpsDomainEventInput,
): Promise<OpsOutboxEntry> {
  const existing = await txOrDocs.find<OpsOutboxEntry>(
    COLLECTIONS.eventOutbox,
    { requestKey: { $eq: entry.requestKey } },
    { limit: 1 },
  );
  if (existing[0]) {
    return existing[0];
  }

  return txOrDocs.insertOne<OpsOutboxEntry>(COLLECTIONS.eventOutbox, {
    requestKey: entry.requestKey,
    type: entry.type,
    version: entry.version ?? 1,
    ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
    data: entry.data,
    status: 'pending',
    attempts: 0,
  });
}

function isDuplicateResult(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    'status' in result &&
    (result as { status?: unknown }).status === 'duplicate'
  );
}

/**
 * Relay pending domain event obligations to the event publisher.
 * Successful deliveries and explicit `{ status: 'duplicate' }` responses are
 * marked `'acknowledged'`. Transient failures keep the entry `'pending'` and
 * record `attempts` + `lastError` for safe retry.
 */
export async function flushOpsEventOutbox(
  docs: IDocumentDatabase,
  publisher: OpsDomainEventPublisher,
  options: FlushOpsEventOutboxOptions = {},
): Promise<FlushOpsEventOutboxResult> {
  const pending = await docs.find<OpsOutboxEntry>(
    COLLECTIONS.eventOutbox,
    { status: { $eq: 'pending' } },
    { sort: { createdAt: 1 }, limit: options.limit ?? 100 },
  );

  const nowIso = (options.now ?? new Date()).toISOString();
  let acknowledged = 0;
  let duplicates = 0;
  let failed = 0;

  for (const entry of pending) {
    try {
      const result = await publisher({
        type: entry.type,
        version: entry.version,
        requestKey: entry.requestKey,
        ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
        data: entry.data,
      });
      if (isDuplicateResult(result)) {
        duplicates++;
      }
      await docs.updateById<OpsOutboxEntry>(COLLECTIONS.eventOutbox, entry.id, {
        $set: {
          status: 'acknowledged',
          attempts: entry.attempts + 1,
          acknowledgedAt: nowIso,
        },
        $unset: {
          lastError: 1,
        },
      });
      acknowledged++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await docs.updateById<OpsOutboxEntry>(COLLECTIONS.eventOutbox, entry.id, {
        $set: {
          attempts: entry.attempts + 1,
          lastError: message,
        },
      });
      failed++;
    }
  }

  return {
    processed: pending.length,
    acknowledged,
    duplicates,
    failed,
  };
}
