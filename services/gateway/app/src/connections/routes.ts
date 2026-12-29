/**
 * @module connections/routes
 *
 * Connection CRUD, dual-secret rotation, and delivery inspection routes
 * (ADR-0071 §2, §3.1; `S-446.2`, `S-446.4`).
 *
 * Security invariants:
 * - In `securedMode`, strictly requires `auth.source === 'browser-session'`
 *   (`browser-operator`); rejects `api-token` (`kbl_pat_*`), `platform-app`
 *   (`kbl_app_*`), `host-runner`, and other machine credentials with
 *   HTTP `403 KB_AUTH_FORBIDDEN`.
 * - Even in local mode, rejects `api-token`, `platform-app`, and `host-runner`.
 * - All reads/updates redact `currentSecret` and `previousSecret`; plaintext
 *   secrets are returned exclusively once on `POST /api/v1/connections` and
 *   `POST /api/v1/connections/:connectionId/rotate`.
 * - Tenant isolation is derived solely from `request.authContext.namespaceId`;
 *   cross-tenant lookups return `404`.
 */

import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import {
  ConnectionAuthConfigSchema,
  ConnectionIdempotencySourceSchema,
  ConnectionRateLimitSchema,
  ConnectionSourceBindingsSchema,
  type AuthContext,
  type ConnectionAuthConfig,
  type ConnectionIdempotencySource,
  type ConnectionRateLimit,
  type ConnectionRecord,
  type ConnectionSourceBindings,
  type DeliveryRecord,
} from '@kb-labs/gateway-contracts';
import {
  CONNECTIONS_COLLECTION,
  ConnectionConflictError,
  DEFAULT_SECRET_GRACE_WINDOW_MS,
  type ConnectionStore,
  type EventInboxStore,
} from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import type { WebhookHistoryStore } from '../webhook/history-store.js';

export interface ConnectionPatchInput {
  readonly enabled?: boolean;
  readonly sourceBindings?: ConnectionSourceBindings;
  readonly rateLimit?: ConnectionRateLimit;
  readonly maxBodyBytes?: number;
}

export type ConnectionStoreWithOptionalUpdate = ConnectionStore & {
  update?: (connectionId: string, patch: ConnectionPatchInput) => Promise<ConnectionRecord | null>;
};

export interface RegisterConnectionRoutesOptions {
  readonly connectionStore: ConnectionStoreWithOptionalUpdate;
  readonly eventInboxStore?: EventInboxStore;
  readonly historyStore?: WebhookHistoryStore;
  /** Optional document database backing fallback for PATCH when ConnectionStore.update is absent. */
  readonly docs?: IDocumentDatabase;
  readonly baseUrl: string;
  readonly securedMode?: boolean;
  readonly logger?: ILogger;
  readonly now?: () => number;
}

export interface RedactedConnectionRecord {
  readonly connectionId: string;
  readonly tenantId: string;
  readonly provider: string;
  readonly enabled: boolean;
  readonly auth: ConnectionAuthConfig;
  readonly webhookUrl: string;
  readonly hasSecret: true;
  readonly hasPreviousSecret: boolean;
  readonly previousExpiresAt?: number;
  readonly lastDeliveryAt?: number;
  readonly idempotencySource?: ConnectionIdempotencySource;
  readonly replayWindowSec?: number;
  readonly requireBodyHashCheck?: boolean;
  readonly sourceBindings?: ConnectionSourceBindings;
  readonly maxBodyBytes?: number;
  readonly rateLimit?: ConnectionRateLimit;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface ConnectionDoc extends BaseDocument {
  connectionId: string;
  tenantId: string;
  provider: string;
  enabled: boolean;
  auth: ConnectionAuthConfig;
  currentSecret: string;
  previousSecret?: string;
  previousExpiresAt?: number;
  idempotencySource?: ConnectionIdempotencySource;
  replayWindowSec?: number;
  requireBodyHashCheck?: boolean;
  sourceBindings?: ConnectionSourceBindings;
  maxBodyBytes?: number;
  rateLimit?: ConnectionRateLimit;
  recordCreatedAt: number;
  recordUpdatedAt: number;
  deletedAt?: number;
}

const DEFAULT_DELIVERIES_LIMIT = 50;
const MAX_DELIVERIES_LIMIT = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

function buildWebhookUrl(baseUrl: string, connectionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/webhooks/v1/${encodeURIComponent(connectionId)}`;
}

function redactConnection(
  record: ConnectionRecord,
  baseUrl: string,
  lastDeliveryAt?: number,
): RedactedConnectionRecord {
  return {
    connectionId: record.connectionId,
    tenantId: record.tenantId,
    provider: record.provider,
    enabled: record.enabled,
    auth: record.auth,
    webhookUrl: buildWebhookUrl(baseUrl, record.connectionId),
    hasSecret: true,
    hasPreviousSecret: record.previousSecret !== undefined,
    ...(record.previousExpiresAt !== undefined ? { previousExpiresAt: record.previousExpiresAt } : {}),
    ...(lastDeliveryAt !== undefined ? { lastDeliveryAt } : {}),
    ...(record.idempotencySource !== undefined ? { idempotencySource: record.idempotencySource } : {}),
    ...(record.replayWindowSec !== undefined ? { replayWindowSec: record.replayWindowSec } : {}),
    ...(record.requireBodyHashCheck !== undefined
      ? { requireBodyHashCheck: record.requireBodyHashCheck }
      : {}),
    ...(record.sourceBindings !== undefined ? { sourceBindings: record.sourceBindings } : {}),
    ...(record.maxBodyBytes !== undefined ? { maxBodyBytes: record.maxBodyBytes } : {}),
    ...(record.rateLimit !== undefined ? { rateLimit: record.rateLimit } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

interface ConnectionDeliveryEntry {
  readonly deliveryId: string;
  readonly eventId: string;
  readonly subscriptionId?: string;
  readonly status: string;
  readonly reason?: string;
  readonly attempts?: number;
  readonly createdAt: number;
  readonly updatedAt?: number;
}

async function resolveLastDeliveryAt(
  historyStore: WebhookHistoryStore | undefined,
  tenantId: string,
  connectionId: string,
): Promise<number | undefined> {
  if (!historyStore) {
    return undefined;
  }
  const records = await historyStore.listEndpoint(tenantId, `conn:${connectionId}`, 'webhook', null);
  const delivered = records.find((record) => record.outcome.type === 'delivered');
  if (!delivered) {
    return undefined;
  }
  const parsed = Date.parse(delivered.receivedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function docToConnectionRecord(doc: ConnectionDoc): ConnectionRecord {
  return {
    connectionId: doc.connectionId,
    tenantId: doc.tenantId,
    provider: doc.provider,
    enabled: doc.enabled,
    auth: doc.auth,
    currentSecret: doc.currentSecret,
    ...(doc.previousSecret !== undefined ? { previousSecret: doc.previousSecret } : {}),
    ...(doc.previousExpiresAt !== undefined ? { previousExpiresAt: doc.previousExpiresAt } : {}),
    ...(doc.idempotencySource !== undefined ? { idempotencySource: doc.idempotencySource } : {}),
    ...(doc.replayWindowSec !== undefined ? { replayWindowSec: doc.replayWindowSec } : {}),
    ...(doc.requireBodyHashCheck !== undefined
      ? { requireBodyHashCheck: doc.requireBodyHashCheck }
      : {}),
    ...(doc.sourceBindings !== undefined ? { sourceBindings: doc.sourceBindings } : {}),
    ...(doc.maxBodyBytes !== undefined ? { maxBodyBytes: doc.maxBodyBytes } : {}),
    ...(doc.rateLimit !== undefined ? { rateLimit: doc.rateLimit } : {}),
    createdAt: doc.recordCreatedAt,
    updatedAt: doc.recordUpdatedAt,
    ...(doc.deletedAt !== undefined ? { deletedAt: doc.deletedAt } : {}),
  };
}

function isLocalOperator(auth: AuthContext): boolean {
  return (
    auth.source === 'local-studio' ||
    (auth.type === 'machine' && auth.userId === 'local-admin' && auth.namespaceId === 'local' && !auth.tokenId)
  );
}

function requireConnectionOperator(
  auth: AuthContext | undefined,
  reply: FastifyReply,
  securedMode: boolean,
): auth is AuthContext {
  if (!auth) {
    void sendAuthError(reply, 401);
    return false;
  }

  if (securedMode) {
    const isBrowserOperator =
      auth.source === 'browser-session' &&
      (auth.assurance === undefined ||
        auth.assurance === 'browser-operator' ||
        auth.assurance === 'owner-reauthenticated');
    if (!isBrowserOperator) {
      void sendAuthError(
        reply,
        403,
        'connections:manage',
        `Credential source "${auth.source ?? auth.type}" cannot manage Connections.`,
      );
      return false;
    }
    return true;
  }

  // Local mode allows local operator and browser sessions, never delegated tokens.
  if (auth.source === 'browser-session' || isLocalOperator(auth)) {
    return true;
  }
  void sendAuthError(
    reply,
    403,
    'connections:manage',
    `Credential source "${auth.source ?? auth.type}" cannot manage Connections.`,
  );
  return false;
}

function sendInvalidInput(reply: FastifyReply, correlationId: string, field: string, message: string) {
  return reply.code(400).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      details: { field },
      message,
      correlationId,
    }),
  });
}

function sendNotFound(reply: FastifyReply, correlationId: string, connectionId: string) {
  return reply.code(404).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
      message: `Connection "${connectionId}" not found`,
      correlationId,
    }),
  });
}

function sendConflict(
  reply: FastifyReply,
  correlationId: string,
  message: string,
  hint?: string,
) {
  return reply.code(409).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', {
      message,
      ...(hint !== undefined ? { hint } : {}),
      correlationId,
    }),
  });
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_DELIVERIES_LIMIT;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_DELIVERIES_LIMIT;
  }
  return Math.min(parsed, MAX_DELIVERIES_LIMIT);
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function parseNonNegativeFinite(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

export function registerConnectionRoutes(
  app: FastifyInstance,
  options: RegisterConnectionRoutesOptions,
): void {
  const { connectionStore, eventInboxStore, historyStore, docs, baseUrl, logger } = options;
  const securedMode = options.securedMode ?? true;
  const now = options.now ?? Date.now;

  // ── GET /api/v1/connections ─────────────────────────────────────────────────

  app.get('/api/v1/connections', { config: { authScope: 'project' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!requireConnectionOperator(auth, reply, securedMode)) {
      return;
    }

    const records = await connectionStore.listByTenant(auth.namespaceId);
    const connections = await Promise.all(
      records.map(async (record) => {
        const lastDeliveryAt = await resolveLastDeliveryAt(
          historyStore,
          auth.namespaceId,
          record.connectionId,
        );
        return redactConnection(record, baseUrl, lastDeliveryAt);
      }),
    );
    return reply.code(200).send({ connections });
  });

  // ── POST /api/v1/connections ────────────────────────────────────────────────

  app.post('/api/v1/connections', { config: { authScope: 'project' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!requireConnectionOperator(auth, reply, securedMode)) {
      return;
    }

    const correlationId = String(request.id);
    if (!isPlainObject(request.body)) {
      return sendInvalidInput(reply, correlationId, 'body', 'Request body must be a JSON object');
    }
    const body = request.body;

    const rawProvider = body['provider'];
    if (typeof rawProvider !== 'string' || rawProvider.trim() === '') {
      return sendInvalidInput(reply, correlationId, 'provider', 'provider must be a non-empty string');
    }
    const provider = rawProvider.trim();

    const parsedAuth = ConnectionAuthConfigSchema.safeParse(body['auth']);
    if (!parsedAuth.success) {
      return sendInvalidInput(reply, correlationId, 'auth', 'auth configuration is invalid');
    }

    let connectionId: string | undefined;
    if (body['connectionId'] !== undefined) {
      if (typeof body['connectionId'] !== 'string' || body['connectionId'].trim() === '') {
        return sendInvalidInput(
          reply,
          correlationId,
          'connectionId',
          'connectionId must be a non-empty string',
        );
      }
      connectionId = body['connectionId'].trim();
    }

    let enabled: boolean | undefined;
    if (body['enabled'] !== undefined) {
      if (typeof body['enabled'] !== 'boolean') {
        return sendInvalidInput(reply, correlationId, 'enabled', 'enabled must be a boolean');
      }
      enabled = body['enabled'];
    }

    let secret: string;
    if (body['secret'] !== undefined) {
      if (typeof body['secret'] !== 'string' || body['secret'].trim() === '') {
        return sendInvalidInput(reply, correlationId, 'secret', 'secret must be a non-empty string');
      }
      secret = body['secret'].trim();
    } else {
      secret = generateWebhookSecret();
    }

    let idempotencySource: ConnectionIdempotencySource | undefined;
    if (body['idempotencySource'] !== undefined) {
      const parsedIdem = ConnectionIdempotencySourceSchema.safeParse(body['idempotencySource']);
      if (!parsedIdem.success) {
        return sendInvalidInput(
          reply,
          correlationId,
          'idempotencySource',
          'idempotencySource is invalid',
        );
      }
      idempotencySource = parsedIdem.data;
    }

    let replayWindowSec: number | undefined;
    if (body['replayWindowSec'] !== undefined) {
      const val = parsePositiveInt(body['replayWindowSec']);
      if (val === null) {
        return sendInvalidInput(
          reply,
          correlationId,
          'replayWindowSec',
          'replayWindowSec must be a positive integer',
        );
      }
      replayWindowSec = val;
    }

    let requireBodyHashCheck: boolean | undefined;
    if (body['requireBodyHashCheck'] !== undefined) {
      if (typeof body['requireBodyHashCheck'] !== 'boolean') {
        return sendInvalidInput(
          reply,
          correlationId,
          'requireBodyHashCheck',
          'requireBodyHashCheck must be a boolean',
        );
      }
      requireBodyHashCheck = body['requireBodyHashCheck'];
    }

    let sourceBindings: ConnectionSourceBindings | undefined;
    if (body['sourceBindings'] !== undefined) {
      const parsedBindings = ConnectionSourceBindingsSchema.safeParse(body['sourceBindings']);
      if (!parsedBindings.success) {
        return sendInvalidInput(reply, correlationId, 'sourceBindings', 'sourceBindings is invalid');
      }
      sourceBindings = parsedBindings.data;
    }

    let maxBodyBytes: number | undefined;
    if (body['maxBodyBytes'] !== undefined) {
      const val = parsePositiveInt(body['maxBodyBytes']);
      if (val === null) {
        return sendInvalidInput(
          reply,
          correlationId,
          'maxBodyBytes',
          'maxBodyBytes must be a positive integer',
        );
      }
      maxBodyBytes = val;
    }

    let rateLimit: ConnectionRateLimit | undefined;
    if (body['rateLimit'] !== undefined) {
      const parsedRate = ConnectionRateLimitSchema.safeParse(body['rateLimit']);
      if (!parsedRate.success) {
        return sendInvalidInput(reply, correlationId, 'rateLimit', 'rateLimit is invalid');
      }
      rateLimit = parsedRate.data;
    }

    // Tenant ID is strictly server-assigned from auth context.
    let created: ConnectionRecord;
    try {
      created = await connectionStore.create({
        ...(connectionId !== undefined ? { connectionId } : {}),
        tenantId: auth.namespaceId,
        provider,
        ...(enabled !== undefined ? { enabled } : {}),
        auth: parsedAuth.data,
        currentSecret: secret,
        ...(idempotencySource !== undefined ? { idempotencySource } : {}),
        ...(replayWindowSec !== undefined ? { replayWindowSec } : {}),
        ...(requireBodyHashCheck !== undefined ? { requireBodyHashCheck } : {}),
        ...(sourceBindings !== undefined ? { sourceBindings } : {}),
        ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
        ...(rateLimit !== undefined ? { rateLimit } : {}),
      });
    } catch (err) {
      if (err instanceof ConnectionConflictError) {
        return sendConflict(reply, correlationId, err.message, err.hint);
      }
      throw err;
    }

    logger?.info('Webhook connection created', {
      connectionId: created.connectionId,
      tenantId: created.tenantId,
      provider: created.provider,
    });

    return reply.code(201).send({
      connection: redactConnection(created, baseUrl),
      webhookUrl: buildWebhookUrl(baseUrl, created.connectionId),
      secret,
    });
  });

  // ── GET /api/v1/connections/:connectionId ───────────────────────────────────

  app.get<{ Params: { connectionId: string } }>(
    '/api/v1/connections/:connectionId',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const auth = request.authContext;
      if (!requireConnectionOperator(auth, reply, securedMode)) {
        return;
      }

      const { connectionId } = request.params;
      const record = await connectionStore.getById(connectionId);
      if (!record || record.tenantId !== auth.namespaceId) {
        return sendNotFound(reply, String(request.id), connectionId);
      }

      const lastDeliveryAt = await resolveLastDeliveryAt(
        historyStore,
        auth.namespaceId,
        record.connectionId,
      );
      return reply.code(200).send({
        connection: redactConnection(record, baseUrl, lastDeliveryAt),
      });
    },
  );

  // ── POST /api/v1/connections/:connectionId/rotate ───────────────────────────

  app.post<{ Params: { connectionId: string } }>(
    '/api/v1/connections/:connectionId/rotate',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const auth = request.authContext;
      if (!requireConnectionOperator(auth, reply, securedMode)) {
        return;
      }

      const correlationId = String(request.id);
      const { connectionId } = request.params;
      const existing = await connectionStore.getById(connectionId);
      if (!existing || existing.tenantId !== auth.namespaceId) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      let newSecret: string = generateWebhookSecret();
      let graceWindowMs: number = DEFAULT_SECRET_GRACE_WINDOW_MS;

      if (request.body !== undefined) {
        if (!isPlainObject(request.body)) {
          return sendInvalidInput(reply, correlationId, 'body', 'Request body must be a JSON object');
        }
        if (request.body['secret'] !== undefined) {
          if (typeof request.body['secret'] !== 'string' || request.body['secret'].trim() === '') {
            return sendInvalidInput(
              reply,
              correlationId,
              'secret',
              'secret must be a non-empty string',
            );
          }
          newSecret = request.body['secret'].trim();
        }
        if (request.body['graceWindowMs'] !== undefined) {
          const val = parseNonNegativeFinite(request.body['graceWindowMs']);
          if (val === null) {
            return sendInvalidInput(
              reply,
              correlationId,
              'graceWindowMs',
              'graceWindowMs must be a non-negative finite number',
            );
          }
          graceWindowMs = val;
        }
      }

      const updated = await connectionStore.rotateSecret(connectionId, newSecret, graceWindowMs);
      logger?.info('Webhook connection secret rotated', {
        connectionId: updated.connectionId,
        tenantId: updated.tenantId,
        previousExpiresAt: updated.previousExpiresAt,
      });

      const lastDeliveryAt = await resolveLastDeliveryAt(
        historyStore,
        auth.namespaceId,
        updated.connectionId,
      );
      return reply.code(200).send({
        connection: redactConnection(updated, baseUrl, lastDeliveryAt),
        webhookUrl: buildWebhookUrl(baseUrl, updated.connectionId),
        secret: newSecret,
        previousExpiresAt: updated.previousExpiresAt,
      });
    },
  );

  // ── PATCH /api/v1/connections/:connectionId ─────────────────────────────────

  app.patch<{ Params: { connectionId: string } }>(
    '/api/v1/connections/:connectionId',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const auth = request.authContext;
      if (!requireConnectionOperator(auth, reply, securedMode)) {
        return;
      }

      const correlationId = String(request.id);
      const { connectionId } = request.params;
      const existing = await connectionStore.getById(connectionId);
      if (!existing || existing.tenantId !== auth.namespaceId) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      if (!isPlainObject(request.body)) {
        return sendInvalidInput(reply, correlationId, 'body', 'Request body must be a JSON object');
      }
      const body = request.body;

      let enabled: boolean | undefined;
      if (body['enabled'] !== undefined) {
        if (typeof body['enabled'] !== 'boolean') {
          return sendInvalidInput(reply, correlationId, 'enabled', 'enabled must be a boolean');
        }
        enabled = body['enabled'];
      }

      let sourceBindings: ConnectionSourceBindings | undefined;
      if (body['sourceBindings'] !== undefined) {
        const parsedBindings = ConnectionSourceBindingsSchema.safeParse(body['sourceBindings']);
        if (!parsedBindings.success) {
          return sendInvalidInput(reply, correlationId, 'sourceBindings', 'sourceBindings is invalid');
        }
        sourceBindings = parsedBindings.data;
      }

      let rateLimit: ConnectionRateLimit | undefined;
      if (body['rateLimit'] !== undefined) {
        const parsedRate = ConnectionRateLimitSchema.safeParse(body['rateLimit']);
        if (!parsedRate.success) {
          return sendInvalidInput(reply, correlationId, 'rateLimit', 'rateLimit is invalid');
        }
        rateLimit = parsedRate.data;
      }

      let maxBodyBytes: number | undefined;
      if (body['maxBodyBytes'] !== undefined) {
        const val = parsePositiveInt(body['maxBodyBytes']);
        if (val === null) {
          return sendInvalidInput(
            reply,
            correlationId,
            'maxBodyBytes',
            'maxBodyBytes must be a positive integer',
          );
        }
        maxBodyBytes = val;
      }

      const patch: ConnectionPatchInput = {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(sourceBindings !== undefined ? { sourceBindings } : {}),
        ...(rateLimit !== undefined ? { rateLimit } : {}),
        ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
      };

      let updated: ConnectionRecord | null = null;
      if (typeof connectionStore.update === 'function') {
        updated = await connectionStore.update(connectionId, patch);
      } else if (docs) {
        const setFields: Partial<ConnectionDoc> = {
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.sourceBindings !== undefined ? { sourceBindings: patch.sourceBindings } : {}),
          ...(patch.rateLimit !== undefined ? { rateLimit: patch.rateLimit } : {}),
          ...(patch.maxBodyBytes !== undefined ? { maxBodyBytes: patch.maxBodyBytes } : {}),
          recordUpdatedAt: now(),
        };
        const updatedDoc = await docs.updateOne<ConnectionDoc>(
          CONNECTIONS_COLLECTION,
          {
            connectionId: { $eq: connectionId },
            tenantId: { $eq: auth.namespaceId },
            deletedAt: { $exists: false },
          },
          { $set: setFields },
        );
        updated = updatedDoc ? docToConnectionRecord(updatedDoc) : null;
      } else {
        return reply.code(501).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Connection update is not configured on this store',
            correlationId,
          }),
        });
      }

      if (!updated) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      const lastDeliveryAt = await resolveLastDeliveryAt(
        historyStore,
        auth.namespaceId,
        updated.connectionId,
      );
      return reply.code(200).send({
        connection: redactConnection(updated, baseUrl, lastDeliveryAt),
      });
    },
  );

  // ── DELETE /api/v1/connections/:connectionId ────────────────────────────────

  app.delete<{ Params: { connectionId: string } }>(
    '/api/v1/connections/:connectionId',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const auth = request.authContext;
      if (!requireConnectionOperator(auth, reply, securedMode)) {
        return;
      }

      const correlationId = String(request.id);
      const { connectionId } = request.params;
      const existing = await connectionStore.getById(connectionId);
      if (!existing || existing.tenantId !== auth.namespaceId) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      const deleted = await connectionStore.delete(connectionId);
      if (!deleted) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      logger?.info('Webhook connection deleted', {
        connectionId,
        tenantId: auth.namespaceId,
      });

      return reply.code(200).send({
        deleted: true,
        connectionId,
      });
    },
  );

  // ── GET /api/v1/connections/:connectionId/deliveries ────────────────────────

  app.get<{ Params: { connectionId: string }; Querystring: { limit?: string } }>(
    '/api/v1/connections/:connectionId/deliveries',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const auth = request.authContext;
      if (!requireConnectionOperator(auth, reply, securedMode)) {
        return;
      }

      const correlationId = String(request.id);
      const { connectionId } = request.params;
      const existing = await connectionStore.getById(connectionId);
      if (!existing || existing.tenantId !== auth.namespaceId) {
        return sendNotFound(reply, correlationId, connectionId);
      }

      if (!eventInboxStore && !historyStore) {
        return reply.code(200).send({ deliveries: [] });
      }

      const limit = parseLimit(request.query.limit);
      const expectedSource = `conn:${connectionId}`;
      const matched: Array<DeliveryRecord | ConnectionDeliveryEntry> = [];
      const seenCorrelationIds = new Set<string>();

      if (eventInboxStore) {
        const allTenantDeliveries = await eventInboxStore.listDeliveries({
          tenantId: auth.namespaceId,
        });

        const eventSourceCache = new Map<string, { source: string | null; correlationId?: string }>();
        for (const delivery of allTenantDeliveries) {
          let meta = eventSourceCache.get(delivery.eventId);
          if (meta === undefined) {
            const eventRecord = await eventInboxStore.getEvent(delivery.eventId);
            meta = eventRecord
              ? { source: eventRecord.event.source, correlationId: eventRecord.event.correlationId }
              : { source: null };
            eventSourceCache.set(delivery.eventId, meta);
          }
          if (meta.source === expectedSource) {
            matched.push(delivery);
            if (meta.correlationId) {
              seenCorrelationIds.add(meta.correlationId);
            }
          }
        }
      }

      if (historyStore) {
        const historyRecords = await historyStore.listEndpoint(
          auth.namespaceId,
          `conn:${connectionId}`,
          'webhook',
          null,
        );
        for (const record of historyRecords) {
          if (record.outcome.type === 'delivered' && seenCorrelationIds.has(record.correlationId)) {
            continue;
          }
          const ts = Date.parse(record.receivedAt);
          const createdAt = Number.isFinite(ts) ? ts : now();
          const isDuplicate = record.handler.endsWith(':duplicate');
          const status = record.outcome.type === 'delivered'
            ? 'delivered'
            : record.outcome.type === 'rejected'
              ? (record.outcome.code === 'rate_limited' ? 'rate_limited' : 'rejected')
              : 'dead_letter';
          const reason = record.outcome.type !== 'delivered'
            ? record.outcome.code
            : isDuplicate
              ? 'duplicate'
              : undefined;
          matched.push({
            deliveryId: record.webhookId,
            eventId: record.correlationId,
            status,
            ...(reason !== undefined ? { reason } : {}),
            attempts: 1,
            createdAt,
            updatedAt: createdAt,
          });
        }
      }

      matched.sort((a, b) => b.createdAt - a.createdAt);
      return reply.code(200).send({ deliveries: matched.slice(0, limit) });
    },
  );
}
