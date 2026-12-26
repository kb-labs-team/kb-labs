/**
 * @module webhook/durable-adapter
 *
 * Bridges `@kb-labs/gateway-core` durable `ConnectionStore` and
 * `EventInboxStore` onto the structural interfaces consumed by
 * `registerWebhookRoutes` (`POST /webhooks/v1/:connectionId`, ADR-0069).
 */

import { randomUUID } from 'node:crypto';
import type { ConnectionRecord, PlatformEvent } from '@kb-labs/gateway-contracts';
import type { ConnectionStore, EventInboxStore } from '@kb-labs/gateway-core';
import type {
  DurableWebhookIngestInput,
  DurableWebhookIngestResult,
  IConnectionLookup,
  IDurableEventIngestor,
  WebhookConnectionRecord,
} from './router.js';

function mapIdempotencySource(source: ConnectionRecord['idempotencySource']): string | undefined {
  if (!source) {
    return undefined;
  }
  return source.kind === 'header' ? `headers["${source.path.toLowerCase()}"]` : source.path;
}

function mapConnectionRecord(record: ConnectionRecord): WebhookConnectionRecord | null {
  if (record.auth.type === 'custom') {
    return null;
  }
  const requestsPerMinute = record.rateLimit
    ? Math.max(1, Math.round((record.rateLimit.maxRequests * 60_000) / record.rateLimit.windowMs))
    : undefined;

  return {
    connectionId: record.connectionId,
    tenantId: record.tenantId,
    provider: record.provider,
    enabled: record.enabled,
    auth: record.auth,
    currentSecret: record.currentSecret,
    ...(record.previousSecret !== undefined ? { previousSecret: record.previousSecret } : {}),
    ...(record.previousExpiresAt !== undefined ? { previousExpiresAt: record.previousExpiresAt } : {}),
    ...(record.idempotencySource ? { idempotencySource: mapIdempotencySource(record.idempotencySource) } : {}),
    ...(record.replayWindowSec !== undefined ? { replayWindowSec: record.replayWindowSec } : {}),
    ...(record.requireBodyHashCheck !== undefined ? { requireBodyHashCheck: record.requireBodyHashCheck } : {}),
    ...(record.sourceBindings ? { sourceBindings: record.sourceBindings } : {}),
    ...(record.maxBodyBytes !== undefined ? { maxBodyBytes: record.maxBodyBytes } : {}),
    ...(requestsPerMinute !== undefined ? { rateLimit: { requestsPerMinute } } : {}),
  };
}

function normalizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    // Never persist raw authorization/signature headers into inbox metadata.
    if (
      lower === 'authorization' ||
      lower === 'cookie' ||
      lower.includes('signature') ||
      lower.includes('secret')
    ) {
      continue;
    }
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

export interface DurableWebhookBridge {
  connections: IConnectionLookup;
  eventIngestor: IDurableEventIngestor;
}

export function createDurableWebhookBridge(deps: {
  connectionStore: ConnectionStore;
  eventInboxStore: EventInboxStore;
  now?: () => number;
}): DurableWebhookBridge {
  const now = deps.now ?? Date.now;

  const connections: IConnectionLookup = {
    async getById(connectionId: string): Promise<WebhookConnectionRecord | null> {
      const record = await deps.connectionStore.getById(connectionId);
      if (!record) {
        return null;
      }
      return mapConnectionRecord(record);
    },
  };

  const eventIngestor: IDurableEventIngestor = {
    async ingestWebhookEvent(input: DurableWebhookIngestInput): Promise<DurableWebhookIngestResult> {
      const eventId = `evt_${randomUUID().replace(/-/g, '')}`;
      const payloadData =
        input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
          ? (input.payload as Record<string, unknown>)
          : { raw: input.payload };

      const event: PlatformEvent = {
        id: eventId,
        type: input.eventType,
        source: `conn:${input.connection.connectionId}`,
        occurredAt: new Date(now()).toISOString(),
        tenantId: input.connection.tenantId,
        correlationId: input.correlationId,
        data: payloadData,
      };

      const result = await deps.eventInboxStore.ingestEvent({
        event,
        dedupKey: `conn:${input.connection.connectionId}:${input.deliveryId}`,
        bodyHash: input.bodyHash,
        requireBodyHashCheck: input.connection.requireBodyHashCheck ?? true,
        headers: normalizeHeaders(input.headers),
      });

      if (result.status === 'replay_rejected') {
        return { status: 'replay_rejected', reason: 'body_hash_replay_detected' };
      }
      return result;
    },
  };

  return { connections, eventIngestor };
}
