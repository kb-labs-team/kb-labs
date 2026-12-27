/**
 * @module webhook/admin-routes
 *
 * Admin HTTP routes for webhook management. Must be registered inside an
 * authenticated scope (request.authContext is expected to be set).
 *
 * Routes:
 *   POST   /api/v1/webhooks/provision              — provision or rotate a secret
 *   GET    /api/v1/webhooks[?pluginId=]             — list declared webhooks
 *   DELETE /api/v1/webhooks/:pluginId/:event        — revoke (single-instance)
 *   DELETE /api/v1/webhooks/:pluginId/:event/:instanceId — revoke (multi-instance)
 *
 * namespaceId is taken from request.authContext — callers operate on their
 * own namespace only. No cross-namespace access.
 *
 * Rate limiting: each route acquires a token at the start and releases in
 * finally after all work completes — ensures the slot is held for the full
 * duration of the operation, not just the guard check.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { sendAuthError } from '../auth/error-response.js';
import type { ICache, ILogger } from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import { WebhookSecretStore } from './secret-store.js';
import { provisionWebhook, type ProvisionBackend } from './provision.js';
import type { WebhookManifestEntry } from './router.js';
import type { WebhookHistoryStore } from './history-store.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RegisterWebhookAdminRoutesOptions {
  cache: ICache;
  logger: ILogger;
  backend: ProvisionBackend;
  manifests: WebhookManifestEntry[];
  baseUrl: string;
  /** Rate limiter — admin routes are always rate-limited. */
  broker: IResourceBroker;
  historyStore: WebhookHistoryStore;
}

// ── Rate limit resources ──────────────────────────────────────────────────────

const RL_PROVISION = 'webhook-admin:provision';
const RL_LIST = 'webhook-admin:list';
const RL_REVOKE = 'webhook-admin:revoke';
const RL_HISTORY = 'webhook-admin:history';

function requireWebhookAdminAuth(
  auth: AuthContext | undefined,
  reply: FastifyReply,
  permission: string,
): auth is AuthContext {
  if (!auth) {
    void sendAuthError(reply, 401);
    return false;
  }
  if (auth.source === 'host-runner' || auth.source === 'platform-app') {
    void sendAuthError(reply, 403, permission, `Credential source "${auth.source}" cannot manage webhooks.`);
    return false;
  }
  if (!permissionSetAllows(auth.permissions, permission)) {
    void sendAuthError(reply, 403, permission);
    return false;
  }
  return true;
}

// ── Public API ────────────────────────────────────────────────────────────────

export function registerWebhookAdminRoutes(
  scope: FastifyInstance,
  options: RegisterWebhookAdminRoutesOptions,
): void {
  const { cache, logger, backend, manifests, baseUrl, broker, historyStore } = options;
  const secretStore = new WebhookSecretStore(cache);

  // Register per-resource rate limits.
  // Admin operations are infrequent; conservative limits prevent abuse.
  broker.registerLimit(RL_PROVISION, { requestsPerMinute: 10 });
  broker.registerLimit(RL_LIST, { requestsPerMinute: 60 });
  broker.registerLimit(RL_REVOKE, { requestsPerMinute: 10 });
  broker.registerLimit(RL_HISTORY, { requestsPerMinute: 60 });

  // ── GET /api/v1/webhooks/history/:webhookId ─────────────────────────────────

  scope.get<{ Params: { webhookId: string } }>(
    '/api/v1/webhooks/history/:webhookId',
    { config: { authScope: 'organization' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!requireWebhookAdminAuth(auth, reply, PERMISSIONS.PLUGINS_READ)) {
        return;
      }

      const acquired = await broker.tryAcquire(RL_HISTORY);
      try {
        if (!acquired.allowed) {
          const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
          return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'Too Many Requests' });
        }
        const record = await historyStore.get(auth.namespaceId, request.params.webhookId);
        if (!record) {
          return reply.code(404).send({ error: 'Webhook history record not found' });
        }
        return reply.code(200).send({ record });
      } finally {
        await acquired.release();
      }
    },
  );

  // ── POST /api/v1/webhooks/provision ─────────────────────────────────────────

  scope.post('/api/v1/webhooks/provision', { config: { authScope: 'organization' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!requireWebhookAdminAuth(auth, reply, PERMISSIONS.PLUGINS_WRITE)) {
      return;
    }

    // Acquire rate-limit token for the FULL duration of the handler so the
    // slot is not released until all work (provisionWebhook) completes.
    const acquired = await broker.tryAcquire(RL_PROVISION);
    try {
      if (!acquired.allowed) {
        const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
        return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'Too Many Requests' });
      }

      const body = request.body as Record<string, unknown> | undefined;
      const pluginId = typeof body?.pluginId === 'string' ? body.pluginId : undefined;
      const event = typeof body?.event === 'string' ? body.event : undefined;
      const instanceId = typeof body?.instanceId === 'string' ? body.instanceId : undefined;

      if (!pluginId) {
        return reply.code(400).send({ error: 'Bad Request', message: 'pluginId is required' });
      }
      if (!event) {
        return reply.code(400).send({ error: 'Bad Request', message: 'event is required' });
      }

      try {
        const result = await provisionWebhook(
          { namespaceId: auth.namespaceId, pluginId, event, instanceId, baseUrl },
          secretStore,
          backend,
          manifests,
          logger,
        );

        return reply.code(200).send({
          url: result.url,
          secret: result.secret,
          rotated: result.rotated,
        });
      } catch (err) {
        if (err instanceof Error && err.message.includes('not found')) {
          return reply.code(404).send({ error: 'Not Found', message: err.message });
        }
        throw err;
      }
    } finally {
      await acquired.release();
    }
  });

  // ── GET /api/v1/webhooks ─────────────────────────────────────────────────────

  scope.get('/api/v1/webhooks', { config: { authScope: 'organization' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!requireWebhookAdminAuth(auth, reply, PERMISSIONS.PLUGINS_READ)) {
      return;
    }

    const acquired = await broker.tryAcquire(RL_LIST);
    try {
      if (!acquired.allowed) {
        const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
        return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'Too Many Requests' });
      }

      const query = request.query as Record<string, string | undefined>;
      const filterPluginId = query.pluginId;

      const webhooks: Array<{ pluginId: string; event: string; multi: boolean; provisioned: boolean }> = [];

      for (const entry of manifests) {
        if (filterPluginId && entry.pluginId !== filterPluginId) { continue; }
        if (!entry.manifest.webhooks?.handlers) { continue; }

        for (const decl of entry.manifest.webhooks.handlers) {
          // For multi webhooks the provisioned check is per-instanceId; we show false
          // at the list level since there is no shared base entry.
          const secretEntry = decl.multi
            ? null
            : await secretStore.get(auth.namespaceId, entry.pluginId, decl.event);

          webhooks.push({
            pluginId: entry.pluginId,
            event: decl.event,
            multi: decl.multi === true,
            provisioned: secretEntry !== null,
          });
        }
      }

      return reply.code(200).send({ webhooks });
    } finally {
      await acquired.release();
    }
  });

  // ── DELETE /api/v1/webhooks/:pluginId/:event ──────────────────────────────────

  scope.delete<{ Params: { pluginId: string; event: string } }>(
    '/api/v1/webhooks/:pluginId/:event',
    { config: { authScope: 'organization' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!requireWebhookAdminAuth(auth, reply, PERMISSIONS.PLUGINS_WRITE)) {
        return;
      }

      const acquired = await broker.tryAcquire(RL_REVOKE);
      try {
        if (!acquired.allowed) {
          const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
          return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'Too Many Requests' });
        }

        const { pluginId, event } = request.params;
        await secretStore.delete(auth.namespaceId, pluginId, event);
        return reply.code(204).send();
      } finally {
        await acquired.release();
      }
    },
  );

  // ── DELETE /api/v1/webhooks/:pluginId/:event/:instanceId ──────────────────────

  scope.delete<{ Params: { pluginId: string; event: string; instanceId: string } }>(
    '/api/v1/webhooks/:pluginId/:event/:instanceId',
    { config: { authScope: 'organization' } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!requireWebhookAdminAuth(auth, reply, PERMISSIONS.PLUGINS_WRITE)) {
        return;
      }

      const acquired = await broker.tryAcquire(RL_REVOKE);
      try {
        if (!acquired.allowed) {
          const retryAfterSec = acquired.waitTimeMs ? Math.max(1, Math.ceil(acquired.waitTimeMs / 1000)) : 1;
          return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ error: 'Too Many Requests' });
        }

        const { pluginId, event, instanceId } = request.params;
        await secretStore.delete(auth.namespaceId, pluginId, event, instanceId);
        return reply.code(204).send();
      } finally {
        await acquired.release();
      }
    },
  );
}
