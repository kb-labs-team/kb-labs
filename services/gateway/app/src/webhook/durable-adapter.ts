/**
 * @module webhook/durable-adapter
 *
 * Bridges `@kb-labs/gateway-core` durable `ConnectionStore` and
 * `EventInboxStore` onto the structural interfaces consumed by
 * `registerWebhookRoutes` (`POST /webhooks/v1/:connectionId`, ADR-0071).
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

const TIMESTAMP_HEADER_NAMES = [
  'x-webhook-timestamp',
  'x-signature-timestamp',
  'x-slack-request-timestamp',
] as const;

function parseWebhookTimestampMs(
  headers: Record<string, string | string[] | undefined>,
): number | undefined {
  for (const name of TIMESTAMP_HEADER_NAMES) {
    let raw: string | string[] | undefined = headers[name];
    if (raw === undefined) {
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name) {
          raw = value;
          break;
        }
      }
    }
    const str = Array.isArray(raw) ? raw[0] : raw;
    if (typeof str !== 'string') {
      continue;
    }
    const trimmed = str.trim();
    if (!trimmed) {
      continue;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) {
        return numeric >= 1e12 ? Math.round(numeric) : Math.round(numeric * 1000);
      }
    }
    const parsedIso = Date.parse(trimmed);
    if (Number.isFinite(parsedIso)) {
      return parsedIso;
    }
  }
  return undefined;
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

const FULL_HEX_SHA_RE = /^[0-9a-f]{40}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Derive a normalized semantic commit-SHA correlation key for verified GitHub
 * webhook events strictly scoped to the event's own payload object.
 * Never mutates the original webhook payload or transport `correlationId`.
 */
export function deriveGitHubCorrelationKey(
  eventType: string,
  payload: Record<string, unknown>,
): string | undefined {
  let rawSha: unknown;
  if (eventType === 'workflow_run' || eventType.startsWith('workflow_run.')) {
    rawSha = isRecord(payload.workflow_run) ? payload.workflow_run.head_sha : undefined;
  } else if (eventType === 'check_suite' || eventType.startsWith('check_suite.')) {
    rawSha = isRecord(payload.check_suite) ? payload.check_suite.head_sha : undefined;
  } else if (eventType === 'check_run' || eventType.startsWith('check_run.')) {
    rawSha = isRecord(payload.check_run) ? payload.check_run.head_sha : undefined;
  } else {
    return undefined;
  }
  if (typeof rawSha !== 'string') {
    return undefined;
  }
  const normalized = rawSha.trim().toLowerCase();
  return FULL_HEX_SHA_RE.test(normalized) ? normalized : undefined;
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

      const correlationKey =
        input.connection.provider === 'github'
          ? deriveGitHubCorrelationKey(input.eventType, payloadData)
          : undefined;

      const event: PlatformEvent = {
        id: eventId,
        type: input.eventType,
        source: `conn:${input.connection.connectionId}`,
        occurredAt: new Date(now()).toISOString(),
        tenantId: input.connection.tenantId,
        correlationId: input.correlationId,
        ...(correlationKey !== undefined ? { correlationKey } : {}),
        data: payloadData,
      };

      const eventTimestampMs = parseWebhookTimestampMs(input.headers);
      const result = await deps.eventInboxStore.ingestEvent({
        event,
        dedupKey: `conn:${input.connection.connectionId}:${input.deliveryId}`,
        bodyHash: input.bodyHash,
        requireBodyHashCheck: input.connection.requireBodyHashCheck ?? true,
        headers: normalizeHeaders(input.headers),
        ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
        ...(input.connection.replayWindowSec !== undefined
          ? { replayWindowSec: input.connection.replayWindowSec }
          : {}),
      });

      if (result.status === 'replay_rejected') {
        return { status: 'replay_rejected', reason: result.reason ?? 'body_hash_replay_detected' };
      }
      if (result.status === 'conflict') {
        return { status: 'replay_rejected', reason: result.reason };
      }
      return result;
    },
  };

  return { connections, eventIngestor };
}
