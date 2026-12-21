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

import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { DEFAULT_PERMISSIONS, type ManifestV3, type PermissionSpec, type WebhookHandlerDecl } from '@kb-labs/plugin-contracts';
import { createErrorEnvelope, normalizeHttpFailure, toErrorEnvelope, type ICache, type ILogger } from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import { globalDispatcher } from '../hosts/dispatcher.js';
import { WebhookSecretStore } from './secret-store.js';
import { WebhookIdempotencyStore } from './idempotency-store.js';
import { verifyWebhookAuth, type WebhookAuthRequest } from './auth.js';
import { sendAuthError } from '../auth/error-response.js';
import type { WebhookHistoryStore } from './history-store.js';
import type { WebhookHistoryOutcome } from '@kb-labs/gateway-contracts';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WebhookManifestEntry {
  pluginId: string;
  manifest: ManifestV3;
  pluginRoot: string;
}

export interface RegisterWebhookRoutesOptions {
  cache: ICache;
  broker: IResourceBroker;
  logger: ILogger;
  manifests: WebhookManifestEntry[];
  baseUrl?: string;
  historyStore: WebhookHistoryStore;
  maxBodyBytes?: number;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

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

/** Entry in the per-plugin declaration lookup map. */
interface DeclEntry {
  pluginId: string;
  decl: WebhookHandlerDecl;
  pluginRoot: string;
  manifest: ManifestV3;
}

// ── Public API ────────────────────────────────────────────────────────────────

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

  // Build lookup maps, validate, register rate limits
  const declMap = new Map<string, DeclEntry>();
  let needsRawBody = false;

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

      if (decl.auth.type === 'hmac' || decl.auth.type === 'custom') {
        needsRawBody = true;
      }
    }
  }

  if (declMap.size === 0) { return 0; }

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

  // Capture raw body for HMAC / custom auth verification.
  // NOTE: this scope must contain only webhook delivery routes — the preParsing
  // hook fires for every route registered here, buffering the body each time.
  if (needsRawBody) {
    const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    scope.addHook('preParsing', async (request, reply, payload) => {
      const contentLengthHeader = request.headers['content-length'];
      const declaredLength = typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : Number.NaN;
      if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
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
        if (totalBytes > maxBodyBytes) {
          reply.header('connection', 'close');
          throw Object.assign(new Error('Request body is too large'), {
            statusCode: 413,
            code: 'FST_ERR_CTP_BODY_TOO_LARGE',
          });
        }
        chunks.push(buf);
      }
      const body = Buffer.concat(chunks);
      request.rawBody = body;
      return Readable.from(body);
    });
  }

  // ── Single-instance handler ─────────────────────────────────────────────────
  // NOTE: pluginIds containing '/' (e.g. @scope/name) must be URL-encoded by
  // callers: '@scope%2Fname' → Fastify decodes back to '@scope/name' in params.

  scope.post<{ Params: { pluginId: string; event: string } }>(
    '/webhooks/:pluginId/:event',
    async (request, reply) => {
      const { pluginId, event } = request.params;
      const entry = declMap.get(`${pluginId}:${event}:single`);
      if (!entry) {
        return reply.code(404).send({ error: 'Webhook not found' });
      }

      return handleWebhook({ request, reply, entry, namespaceHeader: request.headers['x-kb-namespace'], instanceId: undefined, secretStore, idempotencyStore, broker, logger, historyStore, ingress, gatewayUrl: options.baseUrl });
    },
  );

  // ── Multi-instance handler ──────────────────────────────────────────────────

  scope.post<{ Params: { pluginId: string; event: string; instanceId: string } }>(
    '/webhooks/:pluginId/:event/:instanceId',
    async (request, reply) => {
      const { pluginId, event, instanceId } = request.params;
      const entry = declMap.get(`${pluginId}:${event}:multi`);
      if (!entry) {
        return reply.code(404).send({ error: 'Webhook not found' });
      }

      return handleWebhook({ request, reply, entry, namespaceHeader: request.headers['x-kb-namespace'], instanceId, secretStore, idempotencyStore, broker, logger, historyStore, ingress, gatewayUrl: options.baseUrl });
    },
  );

  return declMap.size;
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
    // Verify the manifest-selected auth strategy before challenge, namespace
    // checks, rate limiting, deduplication, or plugin handler dispatch.
    // rawBody is set by the preParsing hook for hmac/custom auth types.
    // Fallback: re-serialize from parsed body for secret auth (no raw body needed).
    // Use empty Buffer for null/undefined body to avoid JSON.stringify artifacts
    // that would break HMAC verification (e.g. stringify(null) = "null").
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
      return sendAuthError(reply, 401);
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

    // Step 5: Idempotency dedup — after auth to prevent unauthenticated callers
    // from poisoning keys and blocking legitimate deliveries (DoS vector).
    // External services that retry deliveries carry the same signature, so they
    // pass auth before hitting the dedup check.
    if (decl.idempotencyKey && request.body) {
      const deliveryKey = getByDotPath(request.body, decl.idempotencyKey);
      if (typeof deliveryKey === 'string') {
        const isDuplicate = await idempotencyStore.checkAndMark(namespaceId, pluginId, decl.event, deliveryKey);
        if (isDuplicate) {
          await writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' });
          return reply.code(200).send({ status: 'duplicate' });
        }
      }
    }

    // Step 6: Build host context
    const hostContext = {
      host: 'webhook' as const,
      event: decl.event,
      source: request.ip,
      payload: request.body,
      namespaceId,
      webhookId,
      ...(instanceId !== undefined ? { instanceId } : {}),
    };

    // Step 7: Resolve execution host
    const hostId = globalDispatcher.firstHostWithCapability(namespaceId, 'execution');
    if (!hostId) {
      await writeHistory(historyStore, request, entry, instanceId, context, {
        type: 'handler_error', code: createErrorEnvelope('KB_RUNTIME_UNEXPECTED').code,
      });
      return reply.code(503).send({ error: 'No execution host connected' });
    }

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

    // Step 8: Dispatch
    if (decl.async) {
      reply.code(202).send({ status: 'accepted', webhookId });
      void globalDispatcher.call(namespaceId, hostId, 'execution', 'execute', dispatchArgs).then(
        () => writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' }),
        async (err: unknown) => {
          await writeHistory(historyStore, request, entry, instanceId, context, { type: 'handler_error', code: toErrorEnvelope(err).code });
          logger.error('Webhook async dispatch failed', err instanceof Error ? err : new Error(String(err)), { pluginId, event: decl.event, webhookId });
        },
      ).catch((err: unknown) => {
        logger.error('Webhook async history write failed', err instanceof Error ? err : new Error(String(err)), { pluginId, event: decl.event, webhookId });
      });
      return;
    }

    try {
      const result = await globalDispatcher.call(namespaceId, hostId, 'execution', 'execute', dispatchArgs);
      await writeHistory(historyStore, request, entry, instanceId, context, { type: 'delivered' });
      return reply.code(200).send({ status: 'ok', webhookId, result });
    } catch (err) {
      await writeHistory(historyStore, request, entry, instanceId, context, { type: 'handler_error', code: toErrorEnvelope(err).code });
      logger.error(
        'Webhook dispatch failed',
        err instanceof Error ? err : new Error(String(err)),
        { pluginId, event: decl.event, webhookId },
      );
      return reply.code(500).send({ error: 'Dispatch failed' });
    }
  } finally {
    await acquired?.release();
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
