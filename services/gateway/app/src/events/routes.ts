/**
 * @module events/routes
 *
 * Platform App programmatic event ingestion (`POST /api/v1/events/emit`,
 * ADR-0071 §2, §3.1; `S-442.1`).
 *
 * Enforces:
 * - Fail-closed authentication (`401` if missing or revoked/expired app).
 * - Principal restriction (`platform-app` only in `securedMode`; local operator
 *   also allowed when `securedMode` is `false`).
 * - Hard block on reserved authoritative system namespaces (`marketplace.*`,
 *   `workflow.*`, `metering.*`, `system.*`) regardless of allowlist.
 * - `manifestPermissions.platform.events` allowlist check (`true` or
 *   `{ publish: string[] }` with exact or `prefix.*` match).
 * - Server-assigned provenance (`source: "app:<appId>"`, `tenantId`,
 *   `projectId`), completely ignoring client-supplied provenance fields.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { PlatformAppsStore } from '@kb-labs/gateway-auth';
import type { AuthContext, PlatformEvent } from '@kb-labs/gateway-contracts';
import type { EventInboxStore } from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import { extractBearerToken } from '../auth/tokens.js';

export const RESERVED_EVENT_NAMESPACE_PREFIXES = [
  'marketplace.',
  'workflow.',
  'metering.',
  'system.',
] as const;

export interface RegisterEventEmitRoutesOptions {
  readonly eventInboxStore: EventInboxStore;
  readonly platformApps?: PlatformAppsStore;
  readonly securedMode?: boolean;
  readonly now?: () => number;
  readonly logger?: ILogger;
}

interface ParsedEmitBody {
  readonly type: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly data: Record<string, unknown>;
  readonly deliveryId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOptionalNonEmptyString(
  raw: Record<string, unknown>,
  field: string,
): { ok: true; value: string | undefined } | { ok: false; field: string; message: string } {
  const value = raw[field];
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, field, message: `${field} must be a non-empty string` };
  }
  return { ok: true, value: value.trim() };
}

function parseEmitBody(
  body: unknown,
): { ok: true; value: ParsedEmitBody } | { ok: false; field: string; message: string } {
  if (!isPlainObject(body)) {
    return { ok: false, field: 'body', message: 'Request body must be a JSON object' };
  }

  const rawType = body['type'];
  if (typeof rawType !== 'string' || rawType.trim() === '') {
    return { ok: false, field: 'type', message: 'type must be a non-empty string' };
  }
  const type = rawType.trim();

  const subject = parseOptionalNonEmptyString(body, 'subject');
  if (!subject.ok) {
    return subject;
  }
  const correlationId = parseOptionalNonEmptyString(body, 'correlationId');
  if (!correlationId.ok) {
    return correlationId;
  }
  const causationId = parseOptionalNonEmptyString(body, 'causationId');
  if (!causationId.ok) {
    return causationId;
  }
  const deliveryId = parseOptionalNonEmptyString(body, 'deliveryId');
  if (!deliveryId.ok) {
    return deliveryId;
  }

  const rawData = body['data'];
  let data: Record<string, unknown> = {};
  if (rawData !== undefined) {
    if (!isPlainObject(rawData)) {
      return { ok: false, field: 'data', message: 'data must be a JSON object' };
    }
    data = rawData;
  }

  return {
    ok: true,
    value: {
      type,
      ...(subject.value !== undefined ? { subject: subject.value } : {}),
      ...(correlationId.value !== undefined ? { correlationId: correlationId.value } : {}),
      ...(causationId.value !== undefined ? { causationId: causationId.value } : {}),
      ...(deliveryId.value !== undefined ? { deliveryId: deliveryId.value } : {}),
      data,
    },
  };
}

function isReservedEventNamespace(eventType: string): boolean {
  const lower = eventType.toLowerCase();
  return RESERVED_EVENT_NAMESPACE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function matchesTopicPattern(eventType: string, pattern: string): boolean {
  if (pattern === '*') {
    return true;
  }
  if (pattern === eventType) {
    return true;
  }
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1); // retains trailing "."
    return eventType.startsWith(prefix);
  }
  return false;
}

function eventsPermissionAllowsPublish(eventsPerm: unknown, eventType: string): boolean {
  if (eventsPerm === true) {
    return true;
  }
  if (!isPlainObject(eventsPerm)) {
    return false;
  }
  const publish = eventsPerm['publish'];
  if (!Array.isArray(publish) || publish.length === 0) {
    return false;
  }
  return publish.some(
    (pattern): pattern is string =>
      typeof pattern === 'string' && matchesTopicPattern(eventType, pattern.trim()),
  );
}

function isLocalOperator(auth: AuthContext): boolean {
  return (
    auth.source === 'local-studio' ||
    (auth.type === 'machine' && auth.userId === 'local-admin' && auth.namespaceId === 'local' && !auth.tokenId)
  );
}

export function registerEventEmitRoutes(
  app: FastifyInstance,
  options: RegisterEventEmitRoutesOptions,
): void {
  const { eventInboxStore, platformApps, logger } = options;
  const securedMode = options.securedMode ?? true;
  const now = options.now ?? Date.now;

  app.post('/api/v1/events/emit', { config: { authScope: 'project' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }

    const isPlatformApp = auth.source === 'platform-app';
    if (!isPlatformApp) {
      if (securedMode || !isLocalOperator(auth)) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Credential source "${auth.source ?? auth.type}" cannot emit events via this endpoint.`,
        );
      }
    }

    let resolvedSourceId: string;
    let resolvedTenantId: string;
    let resolvedProjectId: string | undefined;
    let eventsPermission: unknown;

    if (isPlatformApp) {
      const appId = auth.appId ?? auth.userId;
      if (!platformApps) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          'Platform App store is not configured; cannot verify events.publish allowlist.',
        );
      }

      const bearerToken = extractBearerToken(request.headers.authorization);
      const appRecord =
        bearerToken && bearerToken.startsWith('kbl_app_')
          ? await platformApps.findActive(bearerToken)
          : await platformApps.findActiveById(appId, auth.namespaceId);

      if (!appRecord || appRecord.appId !== appId || appRecord.tenantId !== auth.namespaceId) {
        return sendAuthError(
          reply,
          401,
          undefined,
          'Platform App token is revoked, expired, or inactive.',
        );
      }

      resolvedSourceId = appRecord.appId;
      resolvedTenantId = appRecord.tenantId;
      resolvedProjectId = appRecord.projectId !== '_platform' ? appRecord.projectId : undefined;
      eventsPermission = appRecord.manifestPermissions.platform?.['events'];
    } else {
      resolvedSourceId = auth.userId;
      resolvedTenantId = auth.namespaceId;
      resolvedProjectId =
        auth.projectId !== undefined && auth.projectId !== '_platform' ? auth.projectId : undefined;
      eventsPermission = true;
    }

    const parsed = parseEmitBody(request.body);
    if (!parsed.ok) {
      return reply.code(400).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          details: { field: parsed.field },
          message: parsed.message,
          correlationId: String(request.id),
        }),
      });
    }

    const { type, subject, causationId, deliveryId, data } = parsed.value;

    // Hard-block authoritative system namespaces regardless of allowlist (S-442.1).
    if (isReservedEventNamespace(type)) {
      return reply.code(403).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'events.publish' },
          message: `Event type "${type}" belongs to a reserved system namespace and cannot be emitted via /api/v1/events/emit.`,
          hint: `Reserved namespaces (${RESERVED_EVENT_NAMESPACE_PREFIXES.join(', ')}) are emitted only by platform services. Emit a custom event type instead.`,
          correlationId: String(request.id),
        }),
      });
    }

    // Fail-closed allowlist check against Platform App manifestPermissions.platform.events.
    if (!eventsPermissionAllowsPublish(eventsPermission, type)) {
      return sendAuthError(
        reply,
        403,
        'events.publish',
        `Platform App "${resolvedSourceId}" is not permitted to publish event type "${type}".`,
      );
    }

    // Server-assigned provenance: ignore any client-supplied source, tenantId, or projectId.
    const generatedEventId = `evt_${randomUUID().replace(/-/g, '')}`;
    const correlationId = parsed.value.correlationId ?? randomUUID();
    const dedupKey = deliveryId
      ? `app:${resolvedSourceId}:${deliveryId}`
      : `app:${resolvedSourceId}:${generatedEventId}`;

    const event: PlatformEvent = {
      id: generatedEventId,
      type,
      source: `app:${resolvedSourceId}`,
      ...(subject !== undefined ? { subject } : {}),
      occurredAt: new Date(now()).toISOString(),
      tenantId: resolvedTenantId,
      ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
      correlationId,
      ...(causationId !== undefined ? { causationId } : {}),
      data,
    };

    const result = await eventInboxStore.ingestEvent({ event, dedupKey });

    if (result.status === 'accepted') {
      logger?.debug('Platform App event accepted into Event Inbox', {
        eventId: result.eventId,
        source: event.source,
        type: event.type,
        tenantId: event.tenantId,
      });
      return reply.code(202).send({
        status: 'accepted',
        eventId: result.eventId,
        correlationId,
      });
    }

    if (result.status === 'duplicate') {
      return reply.code(200).send({
        status: 'duplicate',
        eventId: result.eventId,
        correlationId,
      });
    }

    return reply.code(409).send({
      status: 'replay_rejected',
      existingEventId: result.existingEventId,
      correlationId,
    });
  });
}
