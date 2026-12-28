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

import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import {
  isEventPublishPermitted,
  isNamespaceOwnedByPlugin,
  isReservedEventNamespace as isReservedPluginEventNamespace,
  isReservedSystemEventType,
  MAX_EVENT_PAYLOAD_BYTES,
  matchesEventTopic,
  RESERVED_SYSTEM_EVENT_PREFIXES,
  validateEventType,
} from '@kb-labs/plugin-contracts';
import type { PlatformAppsStore } from '@kb-labs/gateway-auth';
import type { AuthContext, EventLineage, PlatformEvent } from '@kb-labs/gateway-contracts';
import { canonicalJsonStringify, type EventInboxStore } from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import { extractBearerToken } from '../auth/tokens.js';
import {
  buildProjectEventCatalog,
  DEFAULT_MAX_PAYLOAD_DEPTH,
  resolveAuthorizedPluginEventDeclaration,
  validatePayloadAgainstJsonSchema,
  type ProjectEventManifest,
} from './catalog.js';

export const RESERVED_EVENT_NAMESPACE_PREFIXES = RESERVED_SYSTEM_EVENT_PREFIXES;

export interface RegisterEventEmitRoutesOptions {
  readonly eventInboxStore: EventInboxStore;
  readonly platformApps?: PlatformAppsStore;
  readonly projectEventManifests?: (
    projectId: string,
    tenantId: string,
  ) => Promise<readonly ProjectEventManifest[]> | readonly ProjectEventManifest[];
  readonly catalogLocales?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly resolveExecutionLineage?: (
    request: FastifyRequest,
    auth: AuthContext,
  ) => EventLineage | undefined;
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
  return isReservedSystemEventType(eventType);
}

function matchesTopicPattern(eventType: string, pattern: string): boolean {
  return matchesEventTopic(pattern, eventType);
}

function isProjectAllowed(auth: AuthContext, projectId: string): boolean {
  if (auth.projectId !== undefined && auth.projectId !== projectId) {
    return false;
  }
  if (auth.patAllowedProjectIds !== undefined && !auth.patAllowedProjectIds.includes(projectId)) {
    return false;
  }
  return true;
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

  // ── GET /api/v1/projects/:projectId/event-catalog ─────────────────────────

  app.get<{
    Params: { projectId: string };
    Querystring: { locale?: string };
  }>(
    '/api/v1/projects/:projectId/event-catalog',
    { config: { authScope: 'project' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const { projectId } = request.params;
      if (!isProjectAllowed(auth, projectId)) {
        return sendAuthError(
          reply,
          403,
          'events.catalog.read',
          `Principal is not authorized to read event catalog for project "${projectId}".`,
        );
      }

      const manifests = options.projectEventManifests
        ? await options.projectEventManifests(projectId, auth.namespaceId)
        : [];
      const locale =
        typeof request.query.locale === 'string' && request.query.locale.trim().length > 0
          ? request.query.locale.trim().toLowerCase()
          : 'en';
      const catalog = buildProjectEventCatalog({
        projectId,
        manifests,
        locale,
        dictionaries: options.catalogLocales,
      });

      return reply.code(200).send({
        ok: true,
        data: {
          entries: catalog.entries,
          revision: catalog.revision,
        },
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/events/publish ───────────────────────

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/events/publish',
    { config: { authScope: 'project' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const { projectId } = request.params;
      if (!isProjectAllowed(auth, projectId)) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Principal is not authorized to publish plugin events for project "${projectId}".`,
        );
      }

      // Platform Apps have `app:<id>` identity and may never publish under `plugin:<id>`.
      if (auth.source === 'platform-app') {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          'Platform Apps cannot publish plugin domain events; use POST /api/v1/events/emit instead.',
        );
      }

      if (!isPlainObject(request.body)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'body' },
            message: 'Request body must be a JSON object',
            correlationId: String(request.id),
          }),
        });
      }

      const body = request.body;
      const rawPluginId = body['pluginId'];
      const rawType = body['type'];
      const rawVersion = body['version'];
      const rawRequestKey = body['requestKey'];
      const rawData = body['data'];

      if (typeof rawPluginId !== 'string' || rawPluginId.trim() === '') {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'pluginId' },
            message: 'pluginId must be a non-empty string',
            correlationId: String(request.id),
          }),
        });
      }
      const pluginId = rawPluginId.trim();

      if (typeof rawType !== 'string' || rawType.trim() === '') {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'type' },
            message: 'type must be a non-empty string',
            correlationId: String(request.id),
          }),
        });
      }
      const typeValidation = validateEventType(rawType.trim());
      if (!typeValidation.valid) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'type', code: 'EVENT_TYPE_INVALID' },
            message: typeValidation.reason,
            correlationId: String(request.id),
          }),
        });
      }
      const type = typeValidation.normalized;

      const version = rawVersion === undefined ? 1 : rawVersion;
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'version' },
            message: 'version must be a positive integer',
            correlationId: String(request.id),
          }),
        });
      }

      if (typeof rawRequestKey !== 'string' || rawRequestKey.trim() === '') {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'requestKey' },
            message: 'requestKey must be a non-empty string',
            correlationId: String(request.id),
          }),
        });
      }
      const requestKey = rawRequestKey.trim();

      if (!isPlainObject(rawData)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'data' },
            message: 'data must be a JSON object',
            correlationId: String(request.id),
          }),
        });
      }

      const subject = parseOptionalNonEmptyString(body, 'subject');
      if (!subject.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: subject.field },
            message: subject.message,
            correlationId: String(request.id),
          }),
        });
      }
      const parsedCorrelationId = parseOptionalNonEmptyString(body, 'correlationId');
      if (!parsedCorrelationId.ok) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: parsedCorrelationId.field },
            message: parsedCorrelationId.message,
            correlationId: String(request.id),
          }),
        });
      }

      // Hard-block reserved platform/internal namespaces regardless of manifest.
      if (isReservedPluginEventNamespace(type)) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Event type "${type}" uses a reserved platform namespace and cannot be published by plugins.`,
        );
      }

      // Verify plugin is installed in this project.
      const manifests = options.projectEventManifests
        ? await options.projectEventManifests(projectId, auth.namespaceId)
        : [];
      const manifest = manifests.find((m) => m.id === pluginId);
      if (!manifest) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Plugin "${pluginId}" is not installed or enabled in project "${projectId}".`,
        );
      }

      // Enforce namespace ownership and strict explicit publish permission.
      if (!isNamespaceOwnedByPlugin(pluginId, type)) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Plugin "${pluginId}" does not own the namespace for event type "${type}".`,
        );
      }
      if (!isEventPublishPermitted(manifest.permissions?.platform?.events, type)) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Plugin "${pluginId}" lacks an explicit permissions.platform.events.publish entry for "${type}".`,
        );
      }

      // Declaration must exist for (type, version) and pass manifest export validation.
      const resolved = resolveAuthorizedPluginEventDeclaration(manifest, type, version);
      if (!resolved) {
        return sendAuthError(
          reply,
          403,
          'events.publish',
          `Plugin "${pluginId}" has no valid declaration for event "${type}" version ${version}.`,
        );
      }

      // Validate payload size, depth, and JSON Schema without echoing raw payload data.
      const validation = validatePayloadAgainstJsonSchema(rawData, resolved.schema, {
        maxBytes: MAX_EVENT_PAYLOAD_BYTES,
        maxDepth: DEFAULT_MAX_PAYLOAD_DEPTH,
      });
      if (!validation.valid) {
        const statusCode = validation.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
        return reply.code(statusCode).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: {
              code: validation.code,
              issues: validation.issues,
            },
            message: `Event payload rejected (${validation.code}).`,
            correlationId: String(request.id),
          }),
        });
      }

      // Server-assigned identity, tenant/project scope, digest, and trusted lineage.
      const tenantId = auth.namespaceId;
      const producerIdentity = `plugin:${pluginId}`;
      const generatedEventId = `evt_${randomUUID().replace(/-/g, '')}`;
      const correlationId = parsedCorrelationId.value ?? randomUUID();
      const trustedLineage = options.resolveExecutionLineage?.(request, auth);
      const dedupKey = `plugin:${tenantId}:${projectId}:${pluginId}:${type}:${version}:${requestKey}`;
      const payloadDigest = createHash('sha256')
        .update(canonicalJsonStringify(rawData))
        .digest('hex');

      const event: PlatformEvent = {
        id: generatedEventId,
        type,
        source: producerIdentity,
        ...(subject.value !== undefined ? { subject: subject.value } : {}),
        occurredAt: new Date(now()).toISOString(),
        tenantId,
        projectId,
        correlationId,
        schemaVersion: version,
        schemaDigest: resolved.schemaDigest,
        producerIdentity,
        ...(trustedLineage !== undefined ? { lineage: trustedLineage } : {}),
        data: rawData,
      };

      const result = await eventInboxStore.ingestEvent({
        event,
        dedupKey,
        payloadDigest,
        requireBodyHashCheck: false,
      });

      if (result.status === 'accepted') {
        logger?.debug('Plugin domain event accepted into Event Inbox', {
          eventId: result.eventId,
          source: producerIdentity,
          type,
          version,
          tenantId,
          projectId,
        });
        return reply.code(202).send({
          ok: true,
          status: 'accepted',
          eventId: result.eventId,
          schemaDigest: resolved.schemaDigest,
          correlationId,
        });
      }

      if (result.status === 'duplicate') {
        return reply.code(200).send({
          ok: true,
          status: 'duplicate',
          eventId: result.eventId,
          schemaDigest: resolved.schemaDigest,
          correlationId,
        });
      }

      if (result.status === 'conflict') {
        return reply.code(409).send({
          ok: false,
          status: 'conflict',
          existingEventId: result.existingEventId,
          reason: result.reason,
          correlationId,
          error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', {
            message: 'An event with the same requestKey was already persisted with a different payload digest.',
            correlationId: String(request.id),
          }),
        });
      }

      return reply.code(409).send({
        ok: false,
        status: 'replay_rejected',
        existingEventId: result.existingEventId,
        correlationId,
      });
    },
  );
}
