/**
 * @module Unified Platform API — single dispatch for any adapter.
 *
 * Route: POST /platform/v1/{adapter}/{method}
 *
 * Provides a single entry point for all platform adapters (LLM, Cache,
 * VectorStore, Analytics, Storage, Embeddings, etc.). Adapter and method
 * come from URL params; arguments come from the request body.
 *
 * Security: only methods explicitly listed in ALLOWED_METHODS are callable.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { platform } from '@kb-labs/core-runtime';
import type { ILogger } from '@kb-labs/core-platform';
import { PermissionError, type PermissionSpec, type PlatformServices } from '@kb-labs/plugin-contracts';
import { applyPluginGovernance, normalizeExecutionScope } from '@kb-labs/plugin-runtime';
import type { PlatformAppsStore } from '@kb-labs/gateway-auth';
import { sendAuthError } from '../auth/error-response.js';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope, toErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { createUxFailureResult, createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import {
  PlatformCallRequestJsonSchema,
  type PlatformCallRequest,
} from '@kb-labs/gateway-contracts';
import {
  createLlmBudgetGuard,
  estimateTextTokens,
  type LlmBudgetGuard,
  type LlmBudgetReservation,
} from '../llm/budget-guard.js';

// ── Method allowlist ──────────────────────────────────────────────────────
// Only methods listed here are callable via the Platform API.
// Internal/lifecycle methods (setSource, shutdown, etc.) are NOT exposed.
// Intentionally static — new methods must be added here explicitly;
// dynamic derivation from the adapter list would bypass security review.

const ALLOWED_METHODS: Record<string, Set<string>> = {
  llm: new Set(['complete', 'stream', 'chatWithTools']),
  cache: new Set(['get', 'set', 'delete', 'clear']),
  vectorStore: new Set(['search', 'upsert', 'delete', 'count']),
  analytics: new Set(['track', 'identify', 'flush', 'getEvents', 'getStats', 'getDailyStats']),
  embeddings: new Set(['embed']),
  storage: new Set(['read', 'write', 'delete', 'list', 'exists']),
  eventBus: new Set(['publish', 'subscribe']),
  documentDatabase: new Set([
    'find', 'findById', 'count',
    'insertOne', 'insertMany',
    'updateOne', 'updateMany', 'updateById',
    'deleteMany', 'deleteById',
    'bulkWrite',
    'ensureCollection',
    'ping',
  ]),
  kvStore: new Set([
    'get', 'getMany',
    'set', 'setMany', 'setIfNotExists',
    'delete', 'exists',
    'cas', 'incr',
    'ttl', 'expire', 'persist',
    'ping',
  ]),
};

const ADMIN_ONLY_ADAPTERS = new Set(['cache', 'storage', 'eventBus', 'documentDatabase', 'kvStore']);
const MUTATING_ADMIN_METHODS: Record<string, ReadonlySet<string>> = {
  cache: new Set(['set', 'delete', 'clear']),
  storage: new Set(['write', 'delete']),
  eventBus: new Set(['publish']),
  documentDatabase: new Set([
    'insertOne', 'insertMany',
    'updateOne', 'updateMany', 'updateById',
    'deleteMany', 'deleteById',
    'bulkWrite',
    'ensureCollection',
  ]),
  kvStore: new Set([
    'set', 'setMany', 'setIfNotExists',
    'delete', 'cas', 'incr', 'expire', 'persist',
  ]),
};
const ADAPTER_CATALOG_PATH = '/platform/v1/adapters';

function sendPlatformFailure(
  reply: FastifyReply,
  statusCode: number,
  error: Parameters<typeof createUxFailureResult>[0],
): FastifyReply {
  return reply.code(statusCode).send(createUxFailureResult(error));
}

// ── Adapter resolution ────────────────────────────────────────────────────

function resolveAdapter(name: string): unknown | undefined {
  // Map URL param to platform property
  const adapterMap: Record<string, () => unknown> = {
    llm: () => platform.llm,
    cache: () => platform.cache,
    analytics: () => platform.analytics,
    vectorStore: () => platform.vectorStore,
    embeddings: () => platform.embeddings,
    storage: () => platform.storage,
    eventBus: () => platform.eventBus,
    documentDatabase: () => platform.documentDatabase,
    kvStore: () => platform.kvStore,
  };

  const getter = adapterMap[name];
  return getter ? getter() : undefined;
}

// ── Streaming detection ───────────────────────────────────────────────────

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    Symbol.asyncIterator in (value as object)
  );
}

function streamErrorEnvelope(
  adapterName: string,
  error: Error,
  correlationId: string,
  timing: 'starting' | 'streaming',
) {
  if (adapterName === 'llm') {
    const providerError = error as Error & { status?: number; statusCode?: number };
    const status = providerError.status ?? providerError.statusCode;
    if (status === 401 || status === 403 || error.name === 'AuthenticationError') {
      return createErrorEnvelope('KB_CONFIG_LLM_KEY_INVALID', {
        details: { provider: 'configured LLM provider' },
        message: 'The LLM provider rejected the configured API key.',
        hint: "Check `platform.adapterOptions.llm.apiKey`, then run `kb config set --scope platform platform.adapterOptions.llm.apiKey '${OPENAI_API_KEY}'` and restart the host.",
        correlationId,
      });
    }
    if (status === 429 || error.name === 'RateLimitError') {
      return createErrorEnvelope('KB_CONFIG_LLM_QUOTA', {
        details: { provider: 'configured LLM provider' },
        message: 'The LLM provider quota or budget is exhausted.',
        hint: 'Check provider quota for the configured model with `kb config get platform.adapterOptions.llm.model --scope platform --json`, then choose a model with available quota.',
        correlationId,
      });
    }
    if (status === 408 || status === 504 || error.name.includes('Timeout')) {
      return createErrorEnvelope('KB_CONFIG_LLM_PROVIDER_TIMEOUT', {
        hint: 'Check `platform.adapterOptions.llm.baseURL` and provider availability with `kb config get platform.adapterOptions.llm.baseURL --scope platform --json`; then retry.',
        correlationId,
      });
    }
    return createErrorEnvelope('KB_CONFIG_LLM_PROVIDER_UNAVAILABLE', {
      hint: 'Check `platform.adapterOptions.llm.baseURL` and provider availability with `kb config get platform.adapterOptions.llm.baseURL --scope platform --json`; then retry.',
      correlationId,
    });
  }
  const owner = adapterName === 'llm' ? 'LLM provider' : `platform adapter "${adapterName}"`;
  return createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
    message: `The configured ${owner} failed while ${timing} the response.`,
    hint: `Run "kb config show --json" and check platform.adapterOptions.${adapterName}, then retry. If it persists, report correlationId.`,
    correlationId,
  });
}

export interface PlatformRouteOptions {
  platformApps?: PlatformAppsStore;
  authEnabled?: boolean;
  budgetGuard?: LlmBudgetGuard;
}

function buildSecuredCallerPermissions(adapterName: string, methodName: string, args: unknown[]): PermissionSpec {
  const isSystemSegment = (value: unknown): boolean =>
    typeof value === 'string' && (value === 'sys' || value.startsWith('sys_') || value.startsWith('sys__') || value.startsWith('auth:') || value.includes('__'));

  if (adapterName === 'cache') {
    const key = methodName === 'clear' ? '*' : args[0];
    if (methodName !== 'clear' && isSystemSegment(key)) {
      return { platform: {} };
    }
    return { platform: { cache: true } };
  }
  if (adapterName === 'storage') {
    return { platform: { storage: true } };
  }
  if (adapterName === 'documentDatabase') {
    const collection = args[0];
    if (methodName === 'ping') {
      return { platform: { database: { document: { owns: [] } } } };
    }
    if (typeof collection === 'string' && collection.length > 0 && !isSystemSegment(collection)) {
      return { platform: { database: { document: { owns: [collection], ddl: { ownCollections: methodName === 'ensureCollection' } } } } };
    }
    return { platform: { database: { document: { owns: [] } } } };
  }
  if (adapterName === 'kvStore') {
    const key = args[0];
    if (isSystemSegment(key)) {
      return { platform: {} };
    }
    return { platform: { database: { kvStore: {} } } };
  }
  return {
    platform: {
      llm: true,
      embeddings: true,
      vectorStore: true,
      analytics: true,
      events: true,
    },
  };
}

function isPermissionDeniedError(err: unknown): err is Error {
  return err instanceof PermissionError || (err instanceof Error && err.name === 'PermissionError');
}

function buildRawPlatformView(): PlatformServices {
  return {
    logger: platform.logger,
    llm: platform.llm,
    cache: platform.cache,
    analytics: platform.analytics,
    vectorStore: platform.vectorStore,
    embeddings: platform.embeddings,
    storage: platform.storage,
    eventBus: platform.eventBus,
    documentDatabase: platform.documentDatabase,
    kvStore: platform.kvStore,
  } as unknown as PlatformServices;
}

// ── Route registration ────────────────────────────────────────────────────

export function registerPlatformRoutes(
  app: FastifyInstance,
  logger: ILogger,
  options?: PlatformRouteOptions,
): void {
  const securedMode = options?.authEnabled !== false;
  const budgetGuard = securedMode
    ? (options?.budgetGuard ?? createLlmBudgetGuard({ kv: (platform as { kvStore?: { incr: (k: string, d: number) => Promise<number>; expire: (k: string, ttl: number) => Promise<boolean>; ttl: (k: string) => Promise<number | null> } }).kvStore }))
    : undefined;
  app.get(
    ADAPTER_CATALOG_PATH,
    {
      config: { uxFixture: { validResult: 'error-envelope' }, authScope: 'project' },
      schema: {
        tags: ['Platform'],
        summary: 'List callable platform adapter methods',
        querystring: { type: 'object', properties: {}, additionalProperties: false },
        response: { 200: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: true },
            data: {
              type: 'object',
              properties: {
                adapters: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
              },
              required: ['adapters'],
            },
          },
          required: ['ok', 'data'],
        } },
      },
    },
    async (request, reply) => {
      if (!request.authContext) {
        return sendAuthError(reply, 401);
      }
      if (request.authContext.source === 'host-runner') {
        return sendAuthError(reply, 403, undefined, 'Host runner credentials cannot access platform adapters.');
      }

      const adapters = Object.fromEntries(
        Object.entries(ALLOWED_METHODS).map(([adapter, methods]) => [adapter, [...methods]]),
      );
      return reply.send(createUxSuccessResult({ adapters }));
    },
  );

  // hide: true — can return SSE (text/event-stream) for streaming adapter calls, incompatible with OpenAPI response schema
  app.post<{ Params: { adapter: string; method: string }; Body: PlatformCallRequest }>(
    '/platform/v1/:adapter/:method',
    {
      config: { uxFixture: { validResult: 'error-envelope' }, authScope: 'project' },
      schema: {
        tags: ['Platform'],
        summary: 'Invoke a platform adapter method',
        hide: true,
        params: {},
        querystring: {},
        body: PlatformCallRequestJsonSchema,
        response: { 200: {} },
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }

      if (auth.source === 'host-runner') {
        return sendAuthError(reply, 403, undefined, 'Host runner credentials cannot invoke platform adapters.');
      }

      if (auth.source === 'api-token') {
        return sendAuthError(reply, 403, undefined, 'Personal API tokens cannot invoke generic platform adapter dispatch.');
      }

      const { adapter: adapterName, method: methodName } = request.params;
      const isMutatingAdmin =
        ADMIN_ONLY_ADAPTERS.has(adapterName) &&
        Object.hasOwn(MUTATING_ADMIN_METHODS, adapterName) &&
        Boolean(MUTATING_ADMIN_METHODS[adapterName]?.has(methodName));

      if (securedMode && auth.source !== 'platform-app' && ADMIN_ONLY_ADAPTERS.has(adapterName)) {
        if (auth.type === 'machine') {
          return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: `platform.${adapterName}` },
            cause: `Raw machine credentials cannot invoke admin-only adapter "${adapterName}" in secured mode.`,
          }));
        }
        const requiredPermission = isMutatingAdmin
          ? PERMISSIONS.PLATFORM_SETTINGS_WRITE
          : PERMISSIONS.PLATFORM_SETTINGS_READ;
        if (!permissionSetAllows(auth.permissions, requiredPermission)) {
          return sendAuthError(reply, 403, requiredPermission, undefined, undefined, { durationMs: 0 });
        }
      }

      if (auth.type === 'user' && ADMIN_ONLY_ADAPTERS.has(adapterName) && !permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ)) {
        return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_READ, undefined, undefined, { durationMs: 0 });
      }

      // 1. Check adapter is in allowlist
      const allowedMethods = Object.hasOwn(ALLOWED_METHODS, adapterName)
        ? ALLOWED_METHODS[adapterName]
        : undefined;
      if (!allowedMethods) {
        return sendPlatformFailure(reply, 404, createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Unknown adapter: "${adapterName}".`,
          hint: `Request GET ${ADAPTER_CATALOG_PATH} to see supported adapter methods, then retry.`,
        }));
      }

      // 2. Check method is allowed
      if (!allowedMethods.has(methodName)) {
        return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'platform adapter method' },
          cause: `Method "${methodName}" is not allowed on adapter "${adapterName}".`,
          hint: `Request GET ${ADAPTER_CATALOG_PATH} to see supported adapter methods, then retry.`,
        }));
      }

      const args = request.body?.args ?? [];

      // 3. Resolve adapter instance (governed for platform-app and secured non-app callers)
      let adapter: unknown | undefined;
      let method: unknown;
      if (auth.source === 'platform-app') {
        const appId = auth.appId ?? auth.userId;
        const appRecord = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
        if (!appRecord) {
          return sendAuthError(reply, 401, undefined, 'Platform app credential is invalid or revoked.');
        }
        try {
          const scope = normalizeExecutionScope({
            mode: 'secured',
            tenantId: appRecord.tenantId,
            projectId: appRecord.projectId,
            userId: '_system',
            actorType: 'app',
            principalId: appRecord.appId,
          });
          const governed = applyPluginGovernance(
            buildRawPlatformView(),
            appRecord.manifestPermissions as PermissionSpec,
            appRecord.appId,
            [],
            undefined,
            undefined,
            scope,
          );
          adapter = (governed as unknown as Record<string, unknown>)[adapterName];
          if (!adapter) {
            return sendPlatformFailure(reply, 503, createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
              details: { service: adapterName, adapter: adapterName, command: `kb marketplace bind ${adapterName}` },
            }));
          }
          // Reading a property on createDeniedService() throws PermissionError synchronously.
          method = (adapter as Record<string, unknown>)[methodName];
        } catch (err) {
          if (isPermissionDeniedError(err)) {
            return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: `platform.${adapterName}` },
              cause: err.message,
            }));
          }
          throw err;
        }
      } else if (securedMode) {
        const rawAdapter = resolveAdapter(adapterName);
        if (!rawAdapter) {
          return sendPlatformFailure(reply, 503, createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
            details: { service: adapterName, adapter: adapterName, command: `kb marketplace bind ${adapterName}` },
          }));
        }
        try {
          const scope = normalizeExecutionScope({
            mode: 'secured',
            tenantId: auth.namespaceId,
            projectId: auth.projectId ?? '_platform',
            userId: auth.type === 'user' ? auth.userId : '_system',
            actorType: 'plugin',
            principalId: `_principal_${auth.type}`,
          });
          const callerPermissions = buildSecuredCallerPermissions(adapterName, methodName, args);
          const governed = applyPluginGovernance(
            buildRawPlatformView(),
            callerPermissions,
            `_principal_${auth.type}`,
            [],
            undefined,
            undefined,
            scope,
          );
          adapter = (governed as unknown as Record<string, unknown>)[adapterName];
          if (!adapter) {
            return sendPlatformFailure(reply, 503, createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
              details: { service: adapterName, adapter: adapterName, command: `kb marketplace bind ${adapterName}` },
            }));
          }
          method = (adapter as Record<string, unknown>)[methodName];
        } catch (err) {
          if (isPermissionDeniedError(err)) {
            return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: `platform.${adapterName}` },
              cause: err.message,
            }));
          }
          throw err;
        }
      } else {
        adapter = resolveAdapter(adapterName);
        if (!adapter) {
          return sendPlatformFailure(reply, 503, createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
            details: { service: adapterName, adapter: adapterName, command: `kb marketplace bind ${adapterName}` },
          }));
        }
        // 4. Check method exists on adapter
        method = (adapter as Record<string, unknown>)[methodName];
      }

      if (typeof method !== 'function') {
        return sendPlatformFailure(reply, 501, createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          message: `Method "${methodName}" is not implemented on adapter "${adapterName}".`,
        }));
      }

      // 5. Parse args
      if (adapterName === 'llm' && methodName === 'stream'
        && (typeof args[0] !== 'string' || args[0].trim().length === 0)) {
        return sendPlatformFailure(reply, 400, createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
          message: 'An LLM stream prompt is required.',
          hint: 'Pass a non-empty prompt as the first stream argument and retry.',
          correlationId: request.id,
        }));
      }

      // Atomic LLM/embeddings spend/token circuit-breaker in secured mode
      let llmReservation: LlmBudgetReservation | undefined;
      let estimatedInputTokens = 0;
      let streamedChars = 0;
      if ((adapterName === 'llm' || adapterName === 'embeddings') && budgetGuard) {
        const promptArg = args[0];
        const optsArg = args[1] && typeof args[1] === 'object'
          ? args[1] as { maxTokens?: number; systemPrompt?: unknown; tools?: unknown }
          : undefined;
        const promptText = typeof promptArg === 'string' ? promptArg : JSON.stringify(promptArg ?? '');
        const systemPromptText = typeof optsArg?.systemPrompt === 'string' ? optsArg.systemPrompt : '';
        const toolsText = optsArg?.tools !== undefined ? JSON.stringify(optsArg.tools) : '';
        estimatedInputTokens = estimateTextTokens(promptText + systemPromptText + toolsText);
        const requestedMaxTokens = adapterName === 'embeddings'
          ? 1
          : (typeof optsArg?.maxTokens === 'number' ? optsArg.maxTokens : undefined);
        const budgetResult = await budgetGuard.reserve({
          tenantId: auth.namespaceId,
          estimatedInputTokens,
          requestedMaxTokens,
        });
        if (!budgetResult.allowed) {
          return reply
            .code(429)
            .header('Retry-After', String(budgetResult.retryAfterSec))
            .send(createUxFailureResult(createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
              details: { retryAfter: `${budgetResult.retryAfterSec} s` },
              message: budgetResult.reason,
              correlationId: request.id,
            })));
        }
        llmReservation = budgetResult.reservation;
      }

      logger.info('Platform API call', {
        adapter: adapterName,
        method: methodName,
        argCount: args.length,
        tenantId: auth.namespaceId,
      });

      // 6. Execute
      const startTime = Date.now();

      try {
        const result = method.apply(adapter, args);

        // Handle async results
        const resolved = result instanceof Promise ? await result : result;

        // 7. Detect streaming response (e.g., llm.stream)
        if (isAsyncIterable(resolved)) {
          const iterator = resolved[Symbol.asyncIterator]();
          let first: IteratorResult<unknown>;
          try {
            first = await iterator.next();
          } catch (err) {
            await llmReservation?.release();
            if (isPermissionDeniedError(err)) {
              return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: `platform.${adapterName}` },
                cause: err.message,
              }));
            }
            const error = err instanceof Error ? err : new Error(String(err));
            logger.error('Platform API stream failed before its first chunk', error, {
              adapter: adapterName,
              method: methodName,
              tenantId: auth.namespaceId,
            });
            return sendPlatformFailure(reply, 502, streamErrorEnvelope(adapterName, error, request.id, 'starting'));
          }

          reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          });
          reply.raw.flushHeaders();

          const writeChunk = (chunk: unknown): void => {
            const data = typeof chunk === 'string' ? chunk : JSON.stringify(chunk);
            streamedChars += data.length;
            if (!reply.raw.writableEnded && !reply.raw.destroyed) {
              reply.raw.write(`data: ${data}\n\n`);
            }
          };

          if (!first.done) {
            writeChunk(first.value);
          }

          while (!first.done && !reply.raw.writableEnded && !reply.raw.destroyed) {
            try {
              first = await iterator.next();
            } catch (err) {
              await llmReservation?.commit(
                estimatedInputTokens + (streamedChars > 0 ? Math.ceil(streamedChars / 4) : 0),
              );
              const error = err instanceof Error ? err : new Error(String(err));
              logger.error('Platform API stream failed after headers were sent', error, {
                adapter: adapterName,
                method: methodName,
                tenantId: auth.namespaceId,
              });
              reply.raw.write(`event: error\ndata: ${JSON.stringify({
              ok: false,
              error: streamErrorEnvelope(adapterName, error, request.id, 'streaming'),
              })}\n\n`);
              reply.raw.end();
              return reply;
            }

            if (!first.done) {
              writeChunk(first.value);
            }
          }

          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.write('data: [DONE]\n\n');
            reply.raw.end();
          }

          await llmReservation?.commit(
            estimatedInputTokens + (streamedChars > 0 ? Math.ceil(streamedChars / 4) : 0),
          );
          return reply;
        }

        // 8. Regular response
        if (llmReservation) {
          const usage = resolved && typeof resolved === 'object' && 'usage' in resolved
            ? (resolved as { usage?: { promptTokens?: number; completionTokens?: number } }).usage
            : undefined;
          const actualTokens = usage
            ? (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)
            : estimatedInputTokens;
          await llmReservation.commit(actualTokens);
        }
        const durationMs = Date.now() - startTime;
        return reply.code(200).send(createUxSuccessResult(
          resolved === undefined ? null : resolved,
          { durationMs },
        ));
      } catch (err) {
        if (reply.raw.headersSent || streamedChars > 0) {
          await llmReservation?.commit(
            estimatedInputTokens + (streamedChars > 0 ? Math.ceil(streamedChars / 4) : 0),
          );
        } else {
          await llmReservation?.release();
        }
        if (isPermissionDeniedError(err) && !reply.raw.headersSent) {
          return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: `platform.${adapterName}` },
            cause: err.message,
          }));
        }
        const error = err instanceof Error ? err : new Error(String(err));
        if (reply.raw.headersSent) {
          logger.error('Platform API stream failed after headers were sent', error, {
            adapter: adapterName,
            method: methodName,
            tenantId: auth.namespaceId,
          });
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.write(`event: error\ndata: ${JSON.stringify({
              ok: false,
              error: streamErrorEnvelope(adapterName, error, request.id, 'streaming'),
            })}\n\n`);
            reply.raw.end();
          }
          return reply;
        }

        logger.error('Platform API error', error, {
          adapter: adapterName,
          method: methodName,
          tenantId: auth.namespaceId,
        });
        const envelope = adapterName === 'llm' && methodName === 'stream'
          ? streamErrorEnvelope(adapterName, error, request.id, 'starting')
          : toErrorEnvelope(error, { correlationId: request.id });
        return sendPlatformFailure(reply, 502, envelope);
      }
    },
  );
}
