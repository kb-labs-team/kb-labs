/**
 * @module webhook/router
 *
 * Registers Fastify routes for manifest-declared webhook handlers.
 *
 * Route patterns:
 *   POST /webhooks/:pluginId/:event              (single-instance)
 *   POST /webhooks/:pluginId/:event/:instanceId  (multi: true)
 *
 * Per-request pipeline:
 *   1. Lookup manifest declaration → 404 if unknown pluginId/event
 *   2. Verify declared auth (secret / hmac / custom) → catalog 401 on failure
 *   3. Validate namespace, apply rate limit, then handle challenge/dedup
 *   4. Dispatch via globalDispatcher → 200 sync / 202 async
 *
 * Security: missing auth on any declaration causes startup rejection; user
 * session auth is not used for webhooks.
 * Plugin code never runs in-process — always dispatched via globalDispatcher.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { DEFAULT_PERMISSIONS, type ManifestV3, type PermissionSpec, type WebhookHandlerDecl } from '@kb-labs/plugin-contracts';
import { createErrorEnvelope, normalizeHttpFailure, toErrorEnvelope, type ICache, type ILogger } from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { executionRegistry } from '../execute/execution-registry.js';
import { WebhookSecretStore } from './secret-store.js';
import { WebhookIdempotencyStore } from './idempotency-store.js';
import { verifyWebhookAuth, type WebhookAuthRequest } from './auth.js';
import type { WebhookHistoryStore } from './history-store.js';
import type { WebhookHistoryOutcome } from '@kb-labs/gateway-contracts';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WebhookManifestEntry {
  pluginId: string;
  manifest: ManifestV3;
  pluginRoot: string;
}

export interface WebhookConnectionAuth {
  type: 'hmac' | 'secret';
  header: string;
  /** Optional prefix stripped before comparing HMAC digest (e.g. 'sha256='). */
  prefix?: string;
}

export interface WebhookConnectionSourceBindings {
  installationId?: string;
  repositoryIds?: string[];
}

export interface WebhookConnectionRecord {
  connectionId: string;
  tenantId: string;
  provider?: string;
  enabled: boolean;
  auth: WebhookConnectionAuth;
  currentSecret: string;
  previousSecret?: string;
  previousExpiresAt?: number;
  idempotencySource?: string;
  eventTypeHeader?: string;
  defaultEventType?: string;
  replayWindowSec?: number;
  requireBodyHashCheck?: boolean;
  sourceBindings?: WebhookConnectionSourceBindings;
  maxBodyBytes?: number;
  rateLimit?: { requestsPerMinute: number };
}

export interface IConnectionLookup {
  getById(connectionId: string): Promise<WebhookConnectionRecord | null>;
}

export interface DurableWebhookIngestInput {
  connection: WebhookConnectionRecord;
  eventType: string;
  deliveryId: string;
  bodyHash: string;
  headers: Record<string, string | string[] | undefined>;
  payload: unknown;
  correlationId: string;
}

export type DurableWebhookIngestResult =
  | { status: 'accepted'; eventId: string }
  | { status: 'duplicate'; eventId: string }
  | { status: 'replay_rejected'; reason?: string };

export interface IDurableEventIngestor {
  ingestWebhookEvent(input: DurableWebhookIngestInput): Promise<DurableWebhookIngestResult>;
}

export interface RegisterWebhookRoutesOptions {
  cache: ICache;
  broker: IResourceBroker;
  logger: ILogger;
  manifests: WebhookManifestEntry[];
  baseUrl?: string;
  historyStore: WebhookHistoryStore;
  maxBodyBytes?: number;
  connections?: IConnectionLookup;
  eventIngestor?: IDurableEventIngestor;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

const WEBHOOK_SESSION_KEY = randomBytes(32);
const HEADER_BRACKET_RE = /^headers\[\s*(['"])([^'"]+)\1\s*\]$/i;
const HEADER_DOT_RE = /^headers\.([A-Za-z0-9-]+)$/i;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_CONNECTION_RPM = 60;

/** Extract a nested value by dot-separated path (e.g. 'delivery.id'). */
function getByDotPath(obj: unknown, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) { return undefined; }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  const direct = headers[lower] ?? headers[name];
  if (direct !== undefined) {
    return Array.isArray(direct) ? direct[0] : direct;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Extract an idempotency key from either HTTP headers
 * (`headers["x-github-delivery"]`, `headers['x-github-delivery']`, `headers.x-github-delivery`)
 * or a body dot-path (e.g. `delivery.id`).
 */
export function extractIdempotencyKey(
  request: { headers: Record<string, string | string[] | undefined>; body?: unknown },
  idempotencyKeyPath: string | undefined,
): string | undefined {
  if (!idempotencyKeyPath) {
    return undefined;
  }
  const trimmed = idempotencyKeyPath.trim();
  const bracketMatch = HEADER_BRACKET_RE.exec(trimmed);
  if (bracketMatch) {
    const val = getHeaderCaseInsensitive(request.headers, bracketMatch[2]!);
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  }
  const dotHeaderMatch = HEADER_DOT_RE.exec(trimmed);
  if (dotHeaderMatch) {
    const val = getHeaderCaseInsensitive(request.headers, dotHeaderMatch[1]!);
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  }
  if (!request.body) {
    return undefined;
  }
  const val = getByDotPath(request.body, trimmed);
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', WEBHOOK_SESSION_KEY).update(a).digest();
  const hb = createHmac('sha256', WEBHOOK_SESSION_KEY).update(b).digest();
  return timingSafeEqual(ha, hb);
}

function isPreviousSecretActive(connection: WebhookConnectionRecord, now: number): boolean {
  return (
    typeof connection.previousSecret === 'string' &&
    connection.previousSecret.length > 0 &&
    typeof connection.previousExpiresAt === 'number' &&
    connection.previousExpiresAt > now
  );
}

function verifyConnectionAuth(
  connection: WebhookConnectionRecord,
  headers: Record<string, string | string[] | undefined>,
  rawBody: Buffer,
  now = Date.now(),
): boolean {
  const headerValue = getHeaderCaseInsensitive(headers, connection.auth.header);
  if (!headerValue) {
    return false;
  }

  if (connection.auth.type === 'secret') {
    if (safeEqual(headerValue, connection.currentSecret)) {
      return true;
    }
    if (isPreviousSecretActive(connection, now) && safeEqual(headerValue, connection.previousSecret!)) {
      return true;
    }
    return false;
  }

  const prefix = connection.auth.prefix;
  const receivedSig = prefix
    ? (headerValue.startsWith(prefix) ? headerValue.slice(prefix.length) : '')
    : headerValue;
  if (!receivedSig) {
    return false;
  }

  const expectedCurrent = createHmac('sha256', connection.currentSecret).update(rawBody).digest('hex');
  if (safeEqual(receivedSig, expectedCurrent)) {
    return true;
  }

  if (isPreviousSecretActive(connection, now)) {
    const expectedPrevious = createHmac('sha256', connection.previousSecret!).update(rawBody).digest('hex');
    if (safeEqual(receivedSig, expectedPrevious)) {
      return true;
    }
  }

  return false;
}

function verifySourceBindings(
  connection: WebhookConnectionRecord,
  payload: unknown,
): boolean {
  const bindings = connection.sourceBindings;
  if (!bindings) {
    return true;
  }

  if (bindings.repositoryIds && bindings.repositoryIds.length > 0) {
    const rawRepoId = getByDotPath(payload, 'repository.id');
    if (typeof rawRepoId !== 'string' && typeof rawRepoId !== 'number') {
      return false;
    }
    const repoId = String(rawRepoId);
    if (!bindings.repositoryIds.some((allowed) => String(allowed) === repoId)) {
      return false;
    }
  }

  if (bindings.installationId !== undefined) {
    const rawInstallId = getByDotPath(payload, 'installation.id');
    if (typeof rawInstallId !== 'string' && typeof rawInstallId !== 'number') {
      return false;
    }
    if (String(rawInstallId) !== String(bindings.installationId)) {
      return false;
    }
  }

  return true;
}

/** Entry in the per-plugin declaration lookup map. */
interface DeclEntry {
  pluginId: string;
  decl: WebhookHandlerDecl;
  pluginRoot: string;
  manifest: ManifestV3;
}

// ── Public API ────────────────────────────────────────────────────────────────

async function sendEarlyFromPreParsing<TPayload>(
  reply: FastifyReply,
  statusCode: number,
  body: unknown,
  payload: TPayload,
): Promise<TPayload> {
  reply.code(statusCode).send(body);
  await reply;
  return payload;
}

async function readBoundedStream(
  reply: FastifyReply,
  payload: NodeJS.ReadableStream,
  limitBytes: number,
  contentLengthHeader: string | string[] | undefined,
): Promise<Buffer> {
  const headerVal = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
  const declaredLength = typeof headerVal === 'string' ? Number(headerVal) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
    reply.header('connection', 'close');
    throw Object.assign(new Error('Request body is too large'), {
      statusCode: 413,
      code: 'FST_ERR_CTP_BODY_TOO_LARGE',
    });
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of payload) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as string);
    totalBytes += buf.length;
    if (totalBytes > limitBytes) {
      reply.header('connection', 'close');
      throw Object.assign(new Error('Request body is too large'), {
        statusCode: 413,
        code: 'FST_ERR_CTP_BODY_TOO_LARGE',
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Register webhook routes from plugin manifests.
 *
 * @returns Number of webhook routes registered.
 * @throws If any declaration is missing an `auth` config.
 */
export async function registerWebhookRoutes(
  scope: FastifyInstance,
  options: RegisterWebhookRoutesOptions,
): Promise<number> {
  const { cache, broker, logger, manifests, historyStore } = options;

  const secretStore = new WebhookSecretStore(cache);
  const idempotencyStore = new WebhookIdempotencyStore(cache);
  const ingress = new WeakMap<FastifyRequest, { webhookId: string; startedAt: number }>();
  const verifiedConnections = new WeakMap<FastifyRequest, WebhookConnectionRecord>();
  const verifiedDeclarations = new WeakMap<FastifyRequest, { entry: DeclEntry; namespaceId: string }>();

  // Build lookup maps, validate, register rate limits
  const declMap = new Map<string, DeclEntry>();

  for (const entry of manifests) {
    const { pluginId, manifest, pluginRoot } = entry;
    if (!manifest.webhooks?.handlers.length) { continue; }

    for (const decl of manifest.webhooks.handlers) {
      if (!decl.auth) {
        throw new Error(`webhook '${pluginId}/${decl.event}' has no auth config`);
      }

      const mapKey = `${pluginId}:${decl.event}:${decl.multi ? 'multi' : 'single'}`;
      declMap.set(mapKey, { pluginId, decl, pluginRoot, manifest });

      broker.registerLimit(`webhook:${pluginId}:${decl.event}`, {
        requestsPerMinute: decl.rateLimit?.requestsPerMinute ?? 60,
      });
    }
  }

  const durableEnabled = Boolean(options.connections && options.eventIngestor);
  if (declMap.size === 0 && !durableEnabled) { return 0; }

  const registeredConnectionLimits = new Map<string, number>();

  scope.addHook('onRequest', async (request, reply) => {
    const context = { webhookId: randomUUID(), startedAt: Date.now() };
    ingress.set(request, context);
    reply.header('X-Webhook-Id', context.webhookId);
  });

  scope.addHook('onError', async (request, reply, error) => {
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
    if (statusCode !== 413) {
      return;
    }
    reply.header('connection', 'close');
    const params = request.params as { pluginId?: string; event?: string; instanceId?: string };
    if (!params.pluginId || !params.event) {
      return;
    }
    const entry = declMap.get(`${params.pluginId}:${params.event}:${params.instanceId === undefined ? 'single' : 'multi'}`);
    if (!entry) {
      return;
    }
    const context = ingress.get(request);
    if (!context) {
      throw new Error('Webhook ingress context is missing');
    }
    await writeHistory(historyStore, request, entry, params.instanceId, context, {
      type: 'rejected',
      code: normalizeHttpFailure(error, {
        correlationId: String(request.id),
        statusCode,
      }).error.code,
    });
  });

  // Capture raw bytes and enforce webhook authentication + per-connection size
  // limits in preParsing before Fastify invokes JSON.parse.
  // NOTE: this scope must contain only webhook delivery routes.
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  scope.addHook('preParsing', async (request, reply, payload) => {
    const routeUrl = request.routeOptions.url;

    if (routeUrl === '/webhooks/v1/:connectionId' && options.connections && options.eventIngestor) {
      const { connectionId } = request.params as { connectionId: string };
      const headers = request.headers as Record<string, string | string[] | undefined>;
      const correlationId = getHeaderCaseInsensitive(headers, 'x-correlation-id') || String(request.id);
      const context = ingress.get(request) ?? { webhookId: randomUUID(), startedAt: Date.now() };

      const connection = await options.connections.getById(connectionId);
      if (!connection || !connection.enabled) {
        const notFoundError = createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: !connection
            ? `Webhook connection "${connectionId}" was not found.`
            : `Webhook connection "${connectionId}" is paused and cannot accept deliveries.`,
          hint: !connection
            ? 'Verify the webhook URL and connection ID in Studio -> Settings -> Connections.'
            : 'Resume this connection in Studio -> Settings -> Connections before retrying delivery.',
          correlationId,
        });
        return sendEarlyFromPreParsing(reply, 404, {
          ok: false,
          error: notFoundError,
          correlationId,
        }, payload);
      }

      const baseEventType = (connection.eventTypeHeader
        ? getHeaderCaseInsensitive(headers, connection.eventTypeHeader)
        : undefined)
        ?? getHeaderCaseInsensitive(headers, 'x-github-event')
        ?? connection.defaultEventType
        ?? 'webhook.event';
      const effectiveLimit = connection.maxBodyBytes !== undefined
        ? Math.min(maxBodyBytes, connection.maxBodyBytes)
        : maxBodyBytes;

      let body: Buffer;
      try {
        body = await readBoundedStream(reply, payload, effectiveLimit, request.headers['content-length']);
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 413) {
          await writeConnectionHistory(
            historyStore,
            logger,
            context,
            connection,
            baseEventType,
            correlationId,
            { type: 'rejected', code: 'payload_too_large' },
          );
          return sendEarlyFromPreParsing(reply, 413, { error: 'Request body is too large' }, payload);
        }
        throw err;
      }

      request.rawBody = body;

      if (!verifyConnectionAuth(connection, headers, body)) {
        logger.warn('Durable webhook auth rejected', { correlationId, connectionId });
        await writeConnectionHistory(
          historyStore,
          logger,
          context,
          connection,
          baseEventType,
          correlationId,
          { type: 'rejected', code: 'invalid_signature' },
        );
        const authError = createErrorEnvelope('KB_AUTH_REQUIRED', {
          details: { gatewayUrl: options.baseUrl ?? 'the configured Gateway URL' },
          message: `Invalid or missing webhook signature for connection "${connectionId}".`,
          hint: `Verify the signing secret and "${connection.auth.header}" header match the active or grace-period secret configured for this connection.`,
          correlationId,
        });
        return sendEarlyFromPreParsing(reply, 401, {
          ok: false,
          error: authError,
          correlationId,
        }, payload);
      }

      verifiedConnections.set(request, connection);
      return Readable.from(body);
    }

    if (
      routeUrl === '/webhooks/:pluginId/:event'
      || routeUrl === '/webhooks/:pluginId/:event/:instanceId'
    ) {
      const { pluginId, event, instanceId } = request.params as {
        pluginId: string;
        event: string;
        instanceId?: string;
      };
      const entry = declMap.get(`${pluginId}:${event}:${instanceId === undefined ? 'single' : 'multi'}`);
      if (!entry) {
        return sendEarlyFromPreParsing(reply, 404, { error: 'Webhook not found' }, payload);
      }

      const body = await readBoundedStream(reply, payload, maxBodyBytes, request.headers['content-length']);
      request.rawBody = body;

      const namespaceHeader = request.headers['x-kb-namespace'];
      const namespaceId = (Array.isArray(namespaceHeader) ? namespaceHeader[0] : namespaceHeader) ?? '';
      const context = ingress.get(request);
      if (!context) {
        throw new Error('Webhook ingress context is missing');
      }

      const authReq: WebhookAuthRequest = {
        headers: request.headers as Record<string, string | string[] | undefined>,
        rawBody: body,
        namespaceId,
        pluginId,
        event: entry.decl.event,
        instanceId,
      };
      const authBackend = entry.decl.auth.type === 'custom'
        ? makeAuthBackend(namespaceId, pluginId)
        : undefined;
      const authResult = await verifyWebhookAuth(
        entry.decl.auth,
        authReq,
        secretStore,
        authBackend,
        entry.pluginRoot,
      );
      if (!authResult.valid) {
        await writeHistory(historyStore, request, entry, instanceId, context, {
          type: 'rejected',
          code: createErrorEnvelope('KB_AUTH_REQUIRED', {
            details: { gatewayUrl: options.baseUrl ?? 'the configured Gateway URL' },
          }).code,
        });
        return sendEarlyFromPreParsing(reply, 401, {
          ok: false,
          error: createErrorEnvelope('KB_AUTH_REQUIRED', {
            details: { gatewayUrl: options.baseUrl ?? 'the configured Gateway URL' },
            message: `Invalid or missing webhook authentication for "${pluginId}/${entry.decl.event}".`,
            hint: 'Verify the webhook signing secret or authorization header configured for this endpoint.',
            correlationId: String(request.id),
          }),
        }, payload);
      }

      verifiedDeclarations.set(request, { entry, namespaceId });
      return Readable.from(body);
    }

    return payload;
  });

  // ── Legacy plugin webhook handlers ──────────────────────────────────────────
  // Only register wildcard plugin routes when at least one plugin manifest
  // declares a webhook handler so unknown /webhooks/<plugin>/<event> requests
  // return Fastify 404 (not auth-gate 401) when only durable ingress is active.
  if (declMap.size > 0) {
    // NOTE: pluginIds containing '/' (e.g. @scope/name) must be URL-encoded by
    // callers: '@scope%2Fname' → Fastify decodes back to '@scope/name' in params.
    scope.post<{ Params: { pluginId: string; event: string } }>(
      '/webhooks/:pluginId/:event',
      // External HMAC-verified webhook ingress; verified by handleWebhook signature check.
      { config: { authScope: 'public' } },
      async (request, reply) => {
        const { pluginId, event } = request.params;
        const entry = declMap.get(`${pluginId}:${event}:single`);
        if (!entry) {
          return reply.code(404).send({ error: 'Webhook not found' });
        }

        return handleWebhook({ request, reply, entry, namespaceHeader: request.headers['x-kb-namespace'], instanceId: undefined, secretStore, idempotencyStore, broker, logger, historyStore, ingress, verifiedDeclarations, gatewayUrl: options.baseUrl });
      },
    );

    scope.post<{ Params: { pluginId: string; event: string; instanceId: string } }>(
      '/webhooks/:pluginId/:event/:instanceId',
      // External HMAC-verified webhook ingress; verified by handleWebhook signature check.
      { config: { authScope: 'public' } },
      async (request, reply) => {
        const { pluginId, event, instanceId } = request.params;
        const entry = declMap.get(`${pluginId}:${event}:multi`);
        if (!entry) {
          return reply.code(404).send({ error: 'Webhook not found' });
        }

        return handleWebhook({ request, reply, entry, namespaceHeader: request.headers['x-kb-namespace'], instanceId, secretStore, idempotencyStore, broker, logger, historyStore, ingress, verifiedDeclarations, gatewayUrl: options.baseUrl });
      },
    );
  }

  // ── Durable connection-backed webhook ingress (ADR-0071, S-440) ───────────
  if (options.connections && options.eventIngestor) {
    const connectionLookup = options.connections;
    const eventIngestor = options.eventIngestor;

    scope.post<{ Params: { connectionId: string } }>(
      '/webhooks/v1/:connectionId',
      // External HMAC-verified webhook ingress; verified by connection signature check.
      { config: { authScope: 'public' } },
      async (request, reply) => {
        const { connectionId } = request.params;
        const headers = request.headers as Record<string, string | string[] | undefined>;
        const correlationId = getHeaderCaseInsensitive(headers, 'x-correlation-id') || String(request.id);
        const context = ingress.get(request) ?? { webhookId: randomUUID(), startedAt: Date.now() };

        const preVerifiedConnection = verifiedConnections.get(request);
        const connection = preVerifiedConnection ?? await connectionLookup.getById(connectionId);
        if (!connection || !connection.enabled) {
          const notFoundError = createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: !connection
              ? `Webhook connection "${connectionId}" was not found.`
              : `Webhook connection "${connectionId}" is paused and cannot accept deliveries.`,
            hint: !connection
              ? 'Verify the webhook URL and connection ID in Studio -> Settings -> Connections.'
              : 'Resume this connection in Studio -> Settings -> Connections before retrying delivery.',
            correlationId,
          });
          return reply.code(404).send({
            ok: false,
            error: notFoundError,
            correlationId,
          });
        }

        const githubHeader = getHeaderCaseInsensitive(headers, 'x-github-event');
        const baseEventType = (connection.eventTypeHeader
          ? getHeaderCaseInsensitive(headers, connection.eventTypeHeader)
          : undefined)
          ?? githubHeader
          ?? connection.defaultEventType
          ?? 'webhook.event';
        const payloadAction =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>).action
            : undefined;
        const eventType =
          (connection.provider === 'github' || githubHeader !== undefined)
          && typeof payloadAction === 'string'
          && payloadAction.trim().length > 0
          && !baseEventType.includes('.')
            ? `${baseEventType}.${payloadAction.trim()}`
            : baseEventType;

        const rawBody: Buffer = request.rawBody
          ?? (request.body == null
            ? Buffer.alloc(0)
            : Buffer.from(typeof request.body === 'string' ? request.body : JSON.stringify(request.body)));

        if (!preVerifiedConnection) {
          if (connection.maxBodyBytes !== undefined && rawBody.length > connection.maxBodyBytes) {
            reply.header('connection', 'close');
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              eventType,
              correlationId,
              { type: 'rejected', code: 'payload_too_large' },
            );
            return reply.code(413).send({ error: 'Request body is too large' });
          }

          if (!verifyConnectionAuth(connection, headers, rawBody)) {
            logger.warn('Durable webhook auth rejected', { correlationId, connectionId });
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              eventType,
              correlationId,
              { type: 'rejected', code: 'invalid_signature' },
            );
            const authError = createErrorEnvelope('KB_AUTH_REQUIRED', {
              details: { gatewayUrl: options.baseUrl ?? 'the configured Gateway URL' },
              message: `Invalid or missing webhook signature for connection "${connectionId}".`,
              hint: `Verify the signing secret and "${connection.auth.header}" header match the active or grace-period secret configured for this connection.`,
              correlationId,
            });
            return reply.code(401).send({
              ok: false,
              error: authError,
              correlationId,
            });
          }
        }

        const rateResource = `webhook:conn:${connectionId}`;
        const rpm = connection.rateLimit?.requestsPerMinute ?? DEFAULT_CONNECTION_RPM;
        if (registeredConnectionLimits.get(rateResource) !== rpm) {
          broker.registerLimit(rateResource, { requestsPerMinute: rpm, safetyMargin: 1 });
          registeredConnectionLimits.set(rateResource, rpm);
        }

        const acquired = await broker.tryAcquire(rateResource);
        if (!acquired.allowed) {
          const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
          await writeConnectionHistory(
            historyStore,
            logger,
            context,
            connection,
            eventType,
            correlationId,
            { type: 'rejected', code: 'rate_limited' },
          );
          return reply.code(429).header('Retry-After', String(retryAfterSec)).send({
            error: 'Too Many Requests',
            retryAfterMs: acquired.waitTimeMs ?? null,
          });
        }

        try {
          if (!verifySourceBindings(connection, request.body)) {
            logger.warn('Durable webhook source binding mismatch', { correlationId, connectionId });
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              eventType,
              correlationId,
              { type: 'rejected', code: 'source_binding_mismatch' },
            );
            return reply.code(403).send({
              error: 'Webhook source binding mismatch',
              code: 'SOURCE_BINDING_MISMATCH',
              correlationId,
            });
          }

          const bodyHash = createHash('sha256').update(rawBody).digest('hex');
          const deliveryId = extractIdempotencyKey(
            { headers, body: request.body },
            connection.idempotencySource,
          )
            ?? getHeaderCaseInsensitive(headers, 'x-github-delivery')
            ?? getHeaderCaseInsensitive(headers, 'x-webhook-id')
            ?? bodyHash;

          let ingestResult: DurableWebhookIngestResult;
          try {
            ingestResult = await eventIngestor.ingestWebhookEvent({
              connection,
              eventType,
              deliveryId,
              bodyHash,
              headers,
              payload: request.body,
              correlationId,
            });
          } catch (err) {
            logger.error(
              'Durable webhook ingestion failed before persist',
              err instanceof Error ? err : new Error(String(err)),
              { correlationId, connectionId, deliveryId },
            );
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              eventType,
              correlationId,
              { type: 'handler_error', code: 'inbox_unavailable' },
            );
            return reply.code(503).send({
              status: 'error',
              error: 'Durable inbox unavailable',
              correlationId,
            });
          }

          if (ingestResult.status === 'replay_rejected') {
            logger.warn('Durable webhook replay rejected', {
              correlationId,
              connectionId,
              deliveryId,
              reason: ingestResult.reason,
            });
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              eventType,
              correlationId,
              { type: 'rejected', code: 'replay_rejected' },
            );
            const conflictError = createErrorEnvelope('KB_ACTIVITY_CONFLICT', {
              message: 'Webhook delivery rejected: delivery ID or payload conflicts with a previously accepted event.',
              hint: 'Use a new unique delivery ID for a different payload, or resend the exact original payload for an idempotent retry.',
              correlationId,
            });
            return reply.code(409).send({
              ok: false,
              status: 'replay_rejected',
              code: 'replay_detected',
              error: conflictError,
              correlationId,
            });
          }

          if (ingestResult.status === 'duplicate') {
            logger.info('Durable webhook duplicate delivery', {
              correlationId,
              eventId: ingestResult.eventId,
              connectionId,
              deliveryId,
            });
            await writeConnectionHistory(
              historyStore,
              logger,
              context,
              connection,
              `${eventType}:duplicate`,
              correlationId,
              { type: 'delivered' },
            );
            return reply.code(200).send({
              status: 'duplicate',
              eventId: ingestResult.eventId,
              correlationId,
            });
          }

          logger.info('Durable webhook accepted', {
            correlationId,
            eventId: ingestResult.eventId,
            connectionId,
            deliveryId,
          });
          await writeConnectionHistory(
            historyStore,
            logger,
            context,
            connection,
            eventType,
            correlationId,
            { type: 'delivered' },
          );
          return reply.code(202).send({
            status: 'accepted',
            eventId: ingestResult.eventId,
            correlationId,
          });
        } finally {
          await acquired.release();
        }
      },
    );
  }

  return declMap.size + (durableEnabled ? 1 : 0);
}

// ── Per-request handler ───────────────────────────────────────────────────────

interface HandleWebhookArgs {
  request: FastifyRequest;
  reply: FastifyReply;
  entry: DeclEntry;
  namespaceHeader: string | string[] | undefined;
  instanceId: string | undefined;
  secretStore: WebhookSecretStore;
  idempotencyStore: WebhookIdempotencyStore;
  broker: IResourceBroker;
  logger: ILogger;
  historyStore: WebhookHistoryStore;
  ingress: WeakMap<FastifyRequest, { webhookId: string; startedAt: number }>;
  verifiedDeclarations: WeakMap<FastifyRequest, { entry: DeclEntry; namespaceId: string }>;
  gatewayUrl?: string;
}

async function handleWebhook({
  request,
  reply,
  entry,
  namespaceHeader,
  instanceId,
  secretStore,
  idempotencyStore,
  broker,
  logger,
  historyStore,
  ingress,
  verifiedDeclarations,
  gatewayUrl,
}: HandleWebhookArgs): Promise<unknown> {
  const { pluginId, decl, pluginRoot, manifest } = entry;

  // Step 1: Resolve namespace
  const namespaceId = (Array.isArray(namespaceHeader) ? namespaceHeader[0] : namespaceHeader) ?? '';
  const context = ingress.get(request);
  if (!context) {
    throw new Error('Webhook ingress context is missing');
  }
  const { webhookId } = context;
  const rateResource = `webhook:${pluginId}:${decl.event}`;
  let acquired: Awaited<ReturnType<IResourceBroker['tryAcquire']>> | undefined;

  try {
    // Authentication runs in preParsing on raw bytes before JSON.parse.
    // Keep this fallback only for direct/bypassed invocations where preParsing did not run.
    if (!verifiedDeclarations.has(request)) {
      const rawBody: Buffer = request.rawBody
        ?? (request.body == null
          ? Buffer.alloc(0)
          : Buffer.from(typeof request.body === 'string' ? request.body : JSON.stringify(request.body)));

      const authReq: WebhookAuthRequest = {
        headers: request.headers as Record<string, string | string[] | undefined>,
        rawBody,
        namespaceId,
        pluginId,
        event: decl.event,
        instanceId,
      };

      const authBackend = decl.auth.type === 'custom'
        ? makeAuthBackend(namespaceId, pluginId)
        : undefined;

      const authResult = await verifyWebhookAuth(decl.auth, authReq, secretStore, authBackend, pluginRoot);
      if (!authResult.valid) {
        await writeHistory(historyStore, request, entry, instanceId, context, {
          type: 'rejected', code: createErrorEnvelope('KB_AUTH_REQUIRED', { details: { gatewayUrl: gatewayUrl ?? 'the configured Gateway URL' } }).code,
        });
        return reply.code(401).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_REQUIRED', {
            details: { gatewayUrl: gatewayUrl ?? 'the configured Gateway URL' },
            message: `Invalid or missing webhook authentication for "${pluginId}/${decl.event}".`,
            hint: 'Verify the webhook signing secret or authorization header configured for this endpoint.',
            correlationId: String(request.id),
          }),
        });
      }
    }

    if (!namespaceId) {
      await writeHistory(historyStore, request, entry, instanceId, context, {
        type: 'rejected', code: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID').code,
      });
      return reply.code(400).send({ error: 'Missing required header: x-kb-namespace' });
    }

    // Rate limiting is a product policy, so it follows webhook authentication.
    acquired = await broker.tryAcquire(rateResource);
    if (!acquired.allowed) {
      await writeHistory(historyStore, request, entry, instanceId, context, {
        type: 'rejected', code: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', { details: { retryAfter: acquired.waitTimeMs ? `${acquired.waitTimeMs} ms` : 'the configured retry interval' } }).code,
      });
      const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
      return reply.code(429).header('Retry-After', String(retryAfterSec)).send({
        error: 'Too Many Requests', retryAfterMs: acquired.waitTimeMs ?? null,
      });
    }

    // Challenge response is also behind the manifest's verifier.
    if (decl.challenge && request.body) {
      const fieldValue = getByDotPath(request.body, decl.challenge.bodyPath);
      if (fieldValue === decl.challenge.value) {
        const replyValue = getByDotPath(request.body, decl.challenge.replyPath);
        const replyKey = decl.challenge.replyPath.split('.').pop()!;
        await writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' });
        return reply.code(200).send({ [replyKey]: replyValue });
      }
    }

    // Step 5: Resolve execution host BEFORE burning idempotency key so offline
    // hosts (503) never cause retries to be dropped as duplicates.
    const deliveryKey = extractIdempotencyKey(
      { headers: request.headers as Record<string, string | string[] | undefined>, body: request.body },
      decl.idempotencyKey,
    );

    const hostId = globalDispatcher.firstHostWithCapability(namespaceId, 'execution');
    if (!hostId) {
      await writeHistory(historyStore, request, entry, instanceId, context, {
        type: 'handler_error', code: createErrorEnvelope('KB_RUNTIME_UNEXPECTED').code,
      });
      return reply.code(503).send({ error: 'No execution host connected' });
    }

    // Step 6: Idempotency dedup — after auth & host availability to prevent
    // unauthenticated poisoning (DoS) and offline-host key burning.
    if (deliveryKey) {
      const isDuplicate = await idempotencyStore.checkAndMark(namespaceId, pluginId, decl.event, deliveryKey, instanceId);
      if (isDuplicate) {
        await writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' });
        return reply.code(200).send({ status: 'duplicate' });
      }
    }

    // Step 7: Build host context
    const hostContext = {
      host: 'webhook' as const,
      event: decl.event,
      source: request.ip,
      payload: request.body,
      namespaceId,
      webhookId,
      ...(instanceId !== undefined ? { instanceId } : {}),
    };

    const dispatchArgs = [{
      pluginId,
      handlerRef: decl.handler,
      input: request.body,
      executionId: webhookId,
      requestId: webhookId,
      descriptor: {
        hostType: 'webhook' as const,
        hostContext,
        pluginId,
        pluginVersion: manifest.version,
        requestId: webhookId,
        mode: 'secured' as const,
        tenantId: namespaceId,
        userId: '_system',
        permissions: (decl.permissions && typeof decl.permissions === 'object' && !Array.isArray(decl.permissions)
          ? decl.permissions
          : DEFAULT_PERMISSIONS) as PermissionSpec,
      },
    }];

    // Step 8: Dispatch (register automation billing in executionRegistry for adapter:call, P1-D)
    executionRegistry.register({
      executionId: webhookId,
      requestId: webhookId,
      namespaceId,
      hostId,
      pluginId,
      handlerRef: `${pluginId}:${decl.event}`,
      billing: {
        installationId: process.env.KB_INSTALLATION_ID ?? 'default',
        mode: 'secured',
        tenantId: namespaceId,
        projectId: '_org',
        subjectKind: 'automation',
        subjectId: `${pluginId}:${decl.event}`,
        credentialKind: 'webhook',
        credentialId: instanceId ?? 'default',
        executingPluginId: pluginId,
        executionId: webhookId,
        operationId: webhookId,
        fundingClass: 'caller',
        settlementOwner: true,
      },
    });
    if (decl.async) {
      reply.code(202).send({ status: 'accepted', webhookId });
      void globalDispatcher.call(namespaceId, hostId, 'execution', 'execute', dispatchArgs).then(
        () => writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' }),
        async (err: unknown) => {
          if (deliveryKey) {
            await idempotencyStore.release(namespaceId, pluginId, decl.event, deliveryKey, instanceId);
          }
          await writeHistory(historyStore, request, entry, instanceId, context, { type: 'handler_error', code: toErrorEnvelope(err).code });
          logger.error('Webhook async dispatch failed', err instanceof Error ? err : new Error(String(err)), { pluginId, event: decl.event, webhookId });
        },
      ).catch((err: unknown) => {
        logger.error('Webhook async history write failed', err instanceof Error ? err : new Error(String(err)), { pluginId, event: decl.event, webhookId });
      }).finally(() => {
        executionRegistry.remove(webhookId);
      });
      return;
    }

    try {
      const result = await globalDispatcher.call(namespaceId, hostId, 'execution', 'execute', dispatchArgs);
      await writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' });
      return reply.code(200).send({ status: 'ok', webhookId, result });
    } catch (err) {
      if (deliveryKey) {
        await idempotencyStore.release(namespaceId, pluginId, decl.event, deliveryKey, instanceId);
      }
      await writeHistory(historyStore, request, entry, instanceId, context, { type: 'handler_error', code: toErrorEnvelope(err).code });
      logger.error(
        'Webhook dispatch failed',
        err instanceof Error ? err : new Error(String(err)),
        { pluginId, event: decl.event, webhookId },
      );
      return reply.code(500).send({ error: 'Dispatch failed' });
    } finally {
      executionRegistry.remove(webhookId);
    }
  } finally {
    await acquired?.release();
  }
}

async function writeConnectionHistory(
  historyStore: WebhookHistoryStore,
  logger: ILogger,
  context: { webhookId: string; startedAt: number },
  connection: WebhookConnectionRecord,
  eventType: string,
  correlationId: string,
  outcome: WebhookHistoryOutcome,
): Promise<void> {
  try {
    await historyStore.record({
      webhookId: context.webhookId,
      project: connection.tenantId,
      receivedAt: new Date(context.startedAt).toISOString(),
      pluginId: `conn:${connection.connectionId}`,
      event: 'webhook',
      handler: eventType,
      instanceId: null,
      outcome,
      durationMs: Math.max(0, Date.now() - context.startedAt),
      correlationId,
    });
  } catch (err) {
    logger.warn('Failed to record durable webhook history', {
      connectionId: connection.connectionId,
      correlationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function writeHistory(
  historyStore: WebhookHistoryStore,
  request: FastifyRequest,
  entry: DeclEntry,
  instanceId: string | undefined,
  context: { webhookId: string; startedAt: number },
  outcome: WebhookHistoryOutcome,
): Promise<void> {
  await historyStore.record({
    webhookId: context.webhookId,
    project: (Array.isArray(request.headers['x-kb-namespace'])
      ? request.headers['x-kb-namespace'][0]
      : request.headers['x-kb-namespace']) ?? '',
    receivedAt: new Date(context.startedAt).toISOString(),
    pluginId: entry.pluginId,
    event: entry.decl.event,
    handler: entry.decl.handler,
    instanceId: instanceId ?? null,
    outcome,
    durationMs: Math.max(0, Date.now() - context.startedAt),
    correlationId: request.id,
  });
}

// ── Auth execution backend for 'custom' auth type ─────────────────────────────

function makeAuthBackend(
  namespaceId: string,
  pluginId: string,
): {
  execute(input: { handlerRef: string; pluginRoot: string; input: unknown }): Promise<unknown>;
} {
  return {
    async execute({ handlerRef, pluginRoot, input }) {
      const hostId = globalDispatcher.firstHostWithCapability(namespaceId, 'execution');
      if (!hostId) { throw new Error('No execution host connected for custom auth'); }
      // Pass pluginId so the host-agent's LocalPluginResolver can find the plugin root,
      // and pluginRoot as an absolute path hint for environments that support it.
      return globalDispatcher.call(namespaceId, hostId, 'execution', 'execute', [
        { pluginId, handlerRef, pluginRoot, input },
      ]);
    },
  };
}
