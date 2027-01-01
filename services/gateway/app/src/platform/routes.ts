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
import {
  ErrorEnvelopeError,
  getCatalogEntry,
  isErrorCode,
  isQuotaExceededError,
  normalizeDisjointLlmUsage,
  totalTokensFromDisjoint,
  type ILogger,
  type PricingCatalogService,
  type PricingDecision,
  type QuotaGovernanceEngine,
  type QuotaMetric,
  type QuotaResource,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import { PermissionError, type PermissionSpec, type PlatformServices } from '@kb-labs/plugin-contracts';
import { applyPluginGovernance, normalizeExecutionScope } from '@kb-labs/plugin-runtime';
import type {
  IPolicyDecisionPoint,
  PlatformAppsStore,
  UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import { sendAuthError } from '../auth/error-response.js';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope, toErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { createUxFailureResult, createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import {
  PlatformCallRequestJsonSchema,
  type PlatformCallRequest,
} from '@kb-labs/gateway-contracts';
import {
  admitAndDispatchGatewayReservations,
  authorizeRetryForReservations,
  buildGatewayBillingContext,
  computeGatewaySettledCostDetails,
  createGatewayQuotaEngine,
  estimateGatewayCostHold,
  estimateTextTokens,
  evaluatePlatformAppLlmModelGrant,
  finalizeFailedQuotaReservations,
  isPlatformAppRecordActive,
  markPendingReconciliationForReservations,
  resolveHeaderScopedAuthContext,
  settleAllActiveQuotaReservations,
  type ActiveQuotaReservation,
  type AdmitGatewayReservationSpec,
  type GatewayCostEstimate,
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
  quotaEngine?: QuotaGovernanceEngine;
  pricingCatalog?: PricingCatalogService;
  pdp?: IPolicyDecisionPoint | UnifiedPolicyDecisionPoint;
  installationId?: string;
  pricingConfig?: UsagePricingConfig;
  configuredAdapters?: { llm?: string; embeddings?: string };
  now?: () => number;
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

const QUOTA_RESOURCES = new Set<QuotaResource>([
  'llm',
  'embeddings',
  'vectorStore',
  'storage',
  'runtime.fs',
  'documentDatabase',
  'kvStore',
  'notifier',
  'eventBus',
  'cache',
]);

function inferQuotaAdmission(
  adapterName: string,
  methodName: string,
  args: unknown[],
): {
  resource: QuotaResource;
  metric: QuotaMetric;
  estimatedUnits: bigint;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  serializedRequest: string;
  messageCount: number;
  toolCount: number;
  model?: string;
} | null {
  if (adapterName === 'llm') {
    const promptArg = args[0];
    const optsArg =
      args[1] && typeof args[1] === 'object'
        ? (args[1] as { maxTokens?: number; systemPrompt?: unknown; tools?: unknown; model?: unknown })
        : undefined;
    const serializedRequest = JSON.stringify({
      prompt: promptArg ?? '',
      systemPrompt: optsArg?.systemPrompt ?? '',
      tools: optsArg?.tools ?? [],
    });
    const estimatedInputTokens = estimateTextTokens(serializedRequest);
    const maxTokens =
      typeof optsArg?.maxTokens === 'number' && Number.isFinite(optsArg.maxTokens) && optsArg.maxTokens > 0
        ? Math.ceil(optsArg.maxTokens)
        : 2048;
    const model = typeof optsArg?.model === 'string' ? optsArg.model : undefined;
    const messageCount = Array.isArray(promptArg) ? promptArg.length : 1;
    const toolCount = Array.isArray(optsArg?.tools) ? optsArg.tools.length : 0;
    return {
      resource: 'llm',
      metric: 'llm.tokens',
      estimatedUnits: BigInt(estimatedInputTokens + maxTokens),
      estimatedInputTokens,
      maxOutputTokens: maxTokens,
      serializedRequest,
      messageCount,
      toolCount,
      model,
    };
  }
  if (adapterName === 'embeddings') {
    const promptArg = args[0];
    const serializedRequest = typeof promptArg === 'string' ? promptArg : JSON.stringify(promptArg ?? '');
    const estimatedInputTokens = estimateTextTokens(serializedRequest);
    // Ignore caller-supplied args[1].model for billing (P2-4); use server adapter model only.
    return {
      resource: 'embeddings',
      metric: 'embeddings.tokens',
      estimatedUnits: BigInt(estimatedInputTokens),
      estimatedInputTokens,
      maxOutputTokens: 0,
      serializedRequest,
      messageCount: Array.isArray(promptArg) ? promptArg.length : 1,
      toolCount: 0,
    };
  }
  if (adapterName === 'vectorStore' && methodName === 'upsert') {
    const items = Array.isArray(args[0]) ? args[0].length : 1;
    return {
      resource: 'vectorStore',
      metric: 'vectorStore.write_ops',
      estimatedUnits: BigInt(Math.max(1, items)),
      estimatedInputTokens: 0,
      maxOutputTokens: 0,
      serializedRequest: '',
      messageCount: 0,
      toolCount: 0,
    };
  }
  if (adapterName === 'storage' && methodName === 'write') {
    const payload = args[1];
    const bytes =
      payload instanceof Uint8Array
        ? payload.byteLength
        : typeof payload === 'string'
          ? Buffer.byteLength(payload, 'utf8')
          : Buffer.byteLength(JSON.stringify(payload ?? ''), 'utf8');
    return {
      resource: 'storage',
      metric: 'storage.write_bytes',
      estimatedUnits: BigInt(Math.max(0, bytes)),
      estimatedInputTokens: 0,
      maxOutputTokens: 0,
      serializedRequest: '',
      messageCount: 0,
      toolCount: 0,
    };
  }
  return null;
}

export function registerPlatformRoutes(
  app: FastifyInstance,
  logger: ILogger,
  options?: PlatformRouteOptions,
): void {
  const securedMode = options?.authEnabled !== false;
  const now = options?.now ?? Date.now;
  const quotaEngine = options?.quotaEngine ?? createGatewayQuotaEngine({ logger, now });

  app.get<{ Querystring: { resource?: string } }>(
    '/platform/v1/quotas/self',
    {
      config: { uxFixture: { validResult: 'error-envelope' }, authScope: 'self' },
      schema: {
        tags: ['Platform', 'Quotas'],
        summary: 'Read-only quota status for the calling app or user (0 reservations)',
        querystring: {
          type: 'object',
          properties: { resource: { type: 'string' } },
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { type: 'boolean', const: true },
              data: {
                type: 'object',
                properties: {
                  items: { type: 'array' },
                  parentHealth: { type: 'string', enum: ['healthy', 'approaching', 'exhausted'] },
                  volatileKvWarning: { type: 'boolean' },
                  evaluatedAtMs: { type: 'number' },
                },
                required: ['items', 'parentHealth', 'evaluatedAtMs'],
              },
            },
            required: ['ok', 'data'],
          },
        },
      },
    },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      if (auth.source === 'host-runner') {
        return sendAuthError(reply, 403, undefined, 'Host runner credentials cannot read quota status.');
      }

      const rawResource = request.query?.resource;
      if (rawResource !== undefined && !QUOTA_RESOURCES.has(rawResource as QuotaResource)) {
        return sendPlatformFailure(
          reply,
          400,
          createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: `Unknown quota resource: "${rawResource}".`,
            correlationId: String(request.id),
          }),
        );
      }
      const resource = rawResource as QuotaResource | undefined;

      let appRecord: Awaited<ReturnType<PlatformAppsStore['findActiveById']>> = null;
      if (auth.source === 'platform-app') {
        const appId = auth.appId ?? auth.userId;
        const fresh = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
        if (!isPlatformAppRecordActive(fresh, now())) {
          return sendAuthError(reply, 401, undefined, 'Platform app credential is invalid, revoked, or expired.');
        }
        appRecord = fresh;
      }

      const statusEngine = options?.quotaEngine ?? quotaEngine ?? createGatewayQuotaEngine({ logger, now });
      if (!statusEngine) {
        return reply.code(200).send(
          createUxSuccessResult({
            items: [],
            parentHealth: 'healthy' as const,
            evaluatedAtMs: now(),
          }),
        );
      }

      const billing = buildGatewayBillingContext(auth, {
        installationId: options?.installationId,
        mode: securedMode ? 'secured' : 'local',
        operationId: String(request.id),
        appRecord: appRecord ?? undefined,
      });

      const status = await statusEngine.getCallerStatus({
        billing,
        resource,
        nowMs: now(),
      });
      return reply.code(200).send(createUxSuccessResult(status));
    },
  );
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
      let platformAppRecord: Awaited<ReturnType<PlatformAppsStore['findActiveById']>> = null;
      let effectiveAuth = auth;
      let governedByPluginPipeline = false;
      if (auth.source === 'platform-app') {
        const appId = auth.appId ?? auth.userId;
        const appRecord = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
        if (!isPlatformAppRecordActive(appRecord, now())) {
          return sendAuthError(reply, 401, undefined, 'Platform app credential is invalid or revoked.');
        }
        platformAppRecord = appRecord;
        const scopedAppAuth = await resolveHeaderScopedAuthContext({
          auth,
          headers: request.headers as Record<string, string | string[] | undefined>,
          securedMode,
          pdp: options?.pdp,
          appRecord,
        });
        if (!scopedAppAuth.ok) {
          return sendPlatformFailure(
            reply,
            scopedAppAuth.status,
            createErrorEnvelope(scopedAppAuth.code, { message: scopedAppAuth.message }),
          );
        }
        effectiveAuth = scopedAppAuth.auth;
        if (adapterName === 'llm') {
          const optsArg =
            args[1] && typeof args[1] === 'object'
              ? (args[1] as { model?: unknown })
              : undefined;
          const requestedModel = typeof optsArg?.model === 'string' ? optsArg.model : undefined;
          const rawLlm = resolveAdapter('llm') as { model?: unknown } | undefined;
          const candidateModels = requestedModel
            ? [requestedModel]
            : typeof rawLlm?.model === 'string'
              ? [rawLlm.model]
              : [];
          const grant = evaluatePlatformAppLlmModelGrant(
            appRecord.manifestPermissions,
            candidateModels,
          );
          if (!grant.allowed) {
            return sendPlatformFailure(reply, 403, createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'platform.llm' },
              cause: grant.reason,
            }));
          }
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
          const appBilling = buildGatewayBillingContext(effectiveAuth, {
            installationId: options?.installationId,
            mode: 'secured',
            operationId: String(request.id),
            appRecord,
          });
          const governed = applyPluginGovernance(
            buildRawPlatformView(),
            appRecord.manifestPermissions as PermissionSpec,
            appRecord.appId,
            [],
            undefined,
            undefined,
            scope,
            false,
            undefined,
            {
              billing: appBilling,
              ...(adapterName !== 'llm' && quotaEngine ? { quotaEngine } : {}),
              ...(options?.pricingConfig ? { usagePricing: options.pricingConfig } : {}),
            },
          );
          governedByPluginPipeline = adapterName !== 'llm' && Boolean(quotaEngine);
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
        const scopedUserAuth = await resolveHeaderScopedAuthContext({
          auth,
          headers: request.headers as Record<string, string | string[] | undefined>,
          securedMode,
          pdp: options?.pdp,
        });
        if (!scopedUserAuth.ok) {
          return sendPlatformFailure(
            reply,
            scopedUserAuth.status,
            createErrorEnvelope(scopedUserAuth.code, { message: scopedUserAuth.message }),
          );
        }
        effectiveAuth = scopedUserAuth.auth;
        const rawAdapter = resolveAdapter(adapterName);
        if (!rawAdapter) {
          return sendPlatformFailure(reply, 503, createErrorEnvelope('KB_ADAPTER_NOT_CONFIGURED', {
            details: { service: adapterName, adapter: adapterName, command: `kb marketplace bind ${adapterName}` },
          }));
        }
        try {
          const scope = normalizeExecutionScope({
            mode: 'secured',
            tenantId: effectiveAuth.namespaceId,
            projectId: effectiveAuth.projectId ?? '_platform',
            userId: effectiveAuth.type === 'user' ? effectiveAuth.userId : '_system',
            actorType: 'plugin',
            principalId: `_principal_${effectiveAuth.type}`,
          });
          const userBilling = buildGatewayBillingContext(effectiveAuth, {
            installationId: options?.installationId,
            mode: 'secured',
            operationId: String(request.id),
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
            false,
            undefined,
            {
              billing: userBilling,
              ...(adapterName !== 'llm' && quotaEngine ? { quotaEngine } : {}),
              ...(options?.pricingConfig ? { usagePricing: options.pricingConfig } : {}),
            },
          );
          governedByPluginPipeline = adapterName !== 'llm' && Boolean(quotaEngine);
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

      // Authoritative quota reservation (tx1 -> tx_dispatch) strictly before adapter I/O / SSE headers
      let activeReservations: ActiveQuotaReservation[] = [];
      let costEstimate: GatewayCostEstimate | undefined;
      let resolvedModelForSettlement: string | undefined;
      let pricingProviderKeyForSettlement: string | undefined;
      let estimatedInputTokens = 0;
      let streamedBytes = 0;
      const admission = inferQuotaAdmission(adapterName, methodName, args);
      if (admission) {
        estimatedInputTokens = admission.estimatedInputTokens;
      }
      if (!governedByPluginPipeline && admission && quotaEngine) {
        const rawAdapterForModel = resolveAdapter(adapterName) as {
          model?: unknown;
          getModel?: () => unknown;
        } | undefined;
        const adapterConfiguredModel =
          typeof rawAdapterForModel?.model === 'string' && rawAdapterForModel.model.trim()
            ? rawAdapterForModel.model.trim()
            : typeof rawAdapterForModel?.getModel === 'function'
              ? (() => {
                  const m = rawAdapterForModel.getModel!();
                  return typeof m === 'string' && m.trim() ? m.trim() : undefined;
                })()
              : undefined;
        // For embeddings, always trust the server-configured adapter model, never caller args (P2-4).
        const resolvedModel =
          admission.resource === 'embeddings'
            ? adapterConfiguredModel
            : (admission.model ?? adapterConfiguredModel);
        resolvedModelForSettlement = resolvedModel;
        const billing = buildGatewayBillingContext(effectiveAuth, {
          installationId: options?.installationId,
          mode: securedMode ? 'secured' : 'local',
          operationId: String(request.id),
          appRecord: platformAppRecord ?? undefined,
        });
        const isPlatformApp = auth.source === 'platform-app';
        const appId = auth.appId ?? auth.userId;

        try {
          if (admission.resource === 'llm') {
            await quotaEngine.enforceMatchingPerCallLimits({
              billing,
              resource: 'llm',
              metric: 'llm.max_tokens_per_request',
              value: admission.estimatedUnits,
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
            await quotaEngine.enforceMatchingBurstLimits({
              billing,
              resource: 'llm',
              metric: 'llm.rpm',
              cost: 1,
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
          } else if (admission.resource === 'embeddings') {
            const batchSize = Array.isArray(args[0]) ? args[0].length : 1;
            await quotaEngine.enforceMatchingPerCallLimits({
              billing,
              resource: 'embeddings',
              metric: 'embeddings.max_batch_items',
              value: BigInt(batchSize),
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
            await quotaEngine.enforceMatchingBurstLimits({
              billing,
              resource: 'embeddings',
              metric: 'embeddings.rpm',
              cost: 1,
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
          } else if (admission.resource === 'vectorStore') {
            const batchSize = Array.isArray(args[0]) ? args[0].length : 1;
            await quotaEngine.enforceMatchingPerCallLimits({
              billing,
              resource: 'vectorStore',
              metric: 'vectorStore.max_upsert_batch',
              value: BigInt(batchSize),
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
            await quotaEngine.enforceMatchingBurstLimits({
              billing,
              resource: 'vectorStore',
              metric: 'vectorStore.write_ops_per_min',
              cost: batchSize,
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
          } else if (admission.resource === 'storage') {
            await quotaEngine.enforceMatchingPerCallLimits({
              billing,
              resource: 'storage',
              metric: 'storage.max_object_bytes',
              value: admission.estimatedUnits,
              actorScopeType: isPlatformApp ? 'app' : undefined,
              nowMs: now(),
            });
          }

          const specs: AdmitGatewayReservationSpec[] = [
            {
              resource: admission.resource,
              metric: admission.metric,
              requestedHoldFemto: admission.estimatedUnits,
              pricingRevision: 'gateway-v1',
              model: resolvedModel,
              actorScopeType: isPlatformApp ? 'app' : undefined,
            },
          ];

          let pricingProviderKey: string | undefined;
          let pricingDecisionRef: PricingDecision | undefined;
          const buildCostEstimateAndSpec = (decision: PricingDecision | undefined, pKey: string) => {
            const est = estimateGatewayCostHold({
              resource: admission.resource as 'llm' | 'embeddings',
              model: resolvedModel,
              serializedRequest: admission.serializedRequest,
              messageCount: admission.messageCount,
              toolCount: admission.toolCount,
              maxOutputTokens: admission.maxOutputTokens,
              pricingDecision: decision,
              pricingConfig: options?.pricingConfig,
            });
            const costSpec: AdmitGatewayReservationSpec = {
              resource: admission.resource,
              metric: 'ai.cost_nano_usd',
              requestedHoldFemto: est.holdFemto,
              pricingRevision: decision?.catalogRevision ?? 'gateway-v1',
              ...(decision ? { pricingDecision: decision } : {}),
              model: resolvedModel,
              provider: pKey,
              isPriced: est.isPriced,
              ...(est.fallbackHoldTokens !== undefined
                ? { fallbackHoldTokens: est.fallbackHoldTokens }
                : {}),
              actorScopeType: isPlatformApp ? 'app' : undefined,
            };
            return { est, costSpec };
          };
          if (admission.resource === 'llm' || admission.resource === 'embeddings') {
            const rawAdapterObj = resolveAdapter(adapterName) as {
              provider?: unknown;
              adapterId?: unknown;
              constructor?: { name?: string };
            } | undefined;
            const rawProviderCandidate =
              typeof rawAdapterObj?.provider === 'string' && rawAdapterObj.provider.trim()
                ? rawAdapterObj.provider
                : typeof rawAdapterObj?.adapterId === 'string' && rawAdapterObj.adapterId.trim()
                  ? rawAdapterObj.adapterId
                  : options?.configuredAdapters?.[admission.resource];
            const normalizeProviderKey = (raw: string | undefined): string => {
              if (!raw || !raw.trim()) {
                const ctorName = rawAdapterObj?.constructor?.name?.toLowerCase() ?? '';
                if (ctorName.includes('vibeproxy')) { return 'vibeproxy'; }
                if (ctorName.includes('openai')) { return 'openai'; }
                if (ctorName.includes('ollama')) { return 'ollama'; }
                if (ctorName.includes('anthropic')) { return 'anthropic'; }
                if (ctorName.includes('gemini')) { return 'gemini'; }
                return '*';
              }
              const cleaned = raw
                .trim()
                .toLowerCase()
                .replace(/^@[^/]+\/adapters-/, '')
                .replace(/^adapters-/, '');
              return cleaned && cleaned !== 'default' && cleaned !== 'unknown' ? cleaned : '*';
            };
            pricingProviderKey = normalizeProviderKey(rawProviderCandidate);
            pricingProviderKeyForSettlement = pricingProviderKey;
            if (options?.pricingCatalog && resolvedModel) {
              pricingDecisionRef = await options.pricingCatalog.resolve({
                resource: admission.resource,
                providerKey: pricingProviderKey,
                model: resolvedModel,
              });
            }
            const built = buildCostEstimateAndSpec(pricingDecisionRef, pricingProviderKey);
            costEstimate = built.est;
            specs.push(built.costSpec);
          }

          const verifyCred = isPlatformApp
            ? async () => {
                const live = await options?.platformApps?.findActiveById(
                  appId,
                  auth.namespaceId,
                );
                if (!isPlatformAppRecordActive(live, now())) {
                  return {
                    ok: false as const,
                    status: 401 as const,
                    reason: 'platform_app_revoked_or_expired',
                  };
                }
                return { ok: true as const };
              }
            : undefined;
          let admitAttempts = 0;
          while (true) {
            try {
              activeReservations = await admitAndDispatchGatewayReservations({
                engine: quotaEngine,
                billing,
                specs,
                now,
                verifyActiveCredential: verifyCred,
              });
              break;
            } catch (admitErr) {
              const isRevConflict =
                admitErr instanceof ErrorEnvelopeError &&
                admitErr.envelope.code === 'KB_QUOTA_PRICING_REVISION_CONFLICT';
              if (
                isRevConflict &&
                options?.pricingCatalog &&
                resolvedModel &&
                pricingProviderKey &&
                (admission.resource === 'llm' || admission.resource === 'embeddings') &&
                admitAttempts < 2
              ) {
                admitAttempts++;
                pricingDecisionRef = await options.pricingCatalog.resolve({
                  resource: admission.resource,
                  providerKey: pricingProviderKey,
                  model: resolvedModel,
                  forceRefresh: true,
                });
                const rebuilt = buildCostEstimateAndSpec(pricingDecisionRef, pricingProviderKey);
                costEstimate = rebuilt.est;
                const costIdx = specs.findIndex((s) => s.metric === 'ai.cost_nano_usd');
                if (costIdx >= 0) {
                  specs[costIdx] = rebuilt.costSpec;
                }
                continue;
              }
              throw admitErr;
            }
          }
          if (costEstimate) {
            const costFallback = activeReservations.find(
              (r) => r.metric === 'ai.cost_nano_usd' && r.fallbackFemtoPerToken !== undefined,
            )?.fallbackFemtoPerToken;
            if (costFallback !== undefined) {
              costEstimate.fallbackFemtoPerToken = costFallback;
            }
          }
        } catch (err) {
          if (isQuotaExceededError(err)) {
            const envelope = err instanceof ErrorEnvelopeError ? err.envelope : err;
            return reply.code(429).send(createUxFailureResult(envelope));
          }
          if (err instanceof ErrorEnvelopeError) {
            const status = isErrorCode(err.envelope.code)
              ? (getCatalogEntry(err.envelope.code).httpStatus ?? 429)
              : 429;
            return reply
              .code(status)
              .send(createUxFailureResult(err.envelope));
          }
          throw err;
        }
      }

      logger.info('Platform API call', {
        adapter: adapterName,
        method: methodName,
        argCount: args.length,
        tenantId: auth.namespaceId,
      });

      // 6. Execute
      const startTime = Date.now();
      let capturedStreamUsage:
        | {
            promptTokens?: number;
            completionTokens?: number;
            billablePromptTokens?: number;
            cacheReadTokens?: number;
            cacheWriteTokens?: number;
            cacheWrite5mTokens?: number;
            cacheWrite1hTokens?: number;
            reasoningTokens?: number;
            promptIncludesCacheRead?: boolean;
            completionIncludesReasoning?: boolean;
            providerUsage?: Record<string, unknown>;
            costUsd?: number | string;
            model?: string;
          }
        | undefined;
      const invokeArgs =
        adapterName === 'llm' && admission
          ? (() => {
              const nextArgs = [...args];
              const existingOpts =
                nextArgs[1] && typeof nextArgs[1] === 'object' && !Array.isArray(nextArgs[1])
                  ? (nextArgs[1] as Record<string, unknown>)
                  : {};
              const existingMeta =
                existingOpts.metadata && typeof existingOpts.metadata === 'object' && !Array.isArray(existingOpts.metadata)
                  ? (existingOpts.metadata as Record<string, unknown>)
                  : {};
              const prevOnUsage =
                typeof existingOpts.onUsage === 'function'
                  ? (existingOpts.onUsage as (u: unknown) => void)
                  : typeof existingMeta.onUsage === 'function'
                    ? (existingMeta.onUsage as (u: unknown) => void)
                    : undefined;
              const onUsage = (u: unknown) => {
                if (u && typeof u === 'object') {
                  capturedStreamUsage = u as typeof capturedStreamUsage;
                }
                prevOnUsage?.(u);
              };
              // Always pin maxTokens to the same ceiling used to compute the cost hold (P1-C).
              nextArgs[1] = {
                ...existingOpts,
                maxTokens: admission.maxOutputTokens,
                ...(methodName === 'stream'
                  ? {
                      onUsage,
                      metadata: { ...existingMeta, onUsage },
                    }
                  : {}),
                ...(methodName !== 'stream' && activeReservations.length > 0
                  ? {
                      requireZeroLiabilityForRetry: true,
                      beforeUpstreamAttempt: async (attempt: number) => {
                        if (attempt > 1) {
                          await authorizeRetryForReservations(activeReservations, now());
                        }
                      },
                    }
                  : {}),
              };
              return nextArgs;
            })()
          : args;

      try {
        const result = method.apply(adapter, invokeArgs);

        // Handle async results
        const resolved = result instanceof Promise ? await result : result;

        // 7. Detect streaming response (e.g., llm.stream)
        if (isAsyncIterable(resolved)) {
          const iterator = resolved[Symbol.asyncIterator]();
          let first: IteratorResult<unknown>;
          try {
            first = await iterator.next();
          } catch (err) {
            await finalizeFailedQuotaReservations(
              activeReservations,
              err,
              'stream_failed_before_first_chunk',
              now(),
            );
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
            streamedBytes += Buffer.byteLength(data, 'utf8');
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
              await finalizeFailedQuotaReservations(
                activeReservations,
                err,
                'stream_failed_mid_stream',
                now(),
                { headersSent: true, streamedBytes },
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

          // ADR-0075 Rev 11 (P0.6): NEVER settle UTF-8 byte counts as verified output tokens.
          const hasTerminalCompletionCount =
            capturedStreamUsage !== undefined &&
            typeof capturedStreamUsage.completionTokens === 'number' &&
            Number.isFinite(capturedStreamUsage.completionTokens) &&
            capturedStreamUsage.completionTokens >= 0 &&
            (streamedBytes === 0 || capturedStreamUsage.completionTokens > 0);
          if (capturedStreamUsage && hasTerminalCompletionCount && admission?.resource === 'llm') {
            const disjoint = normalizeDisjointLlmUsage({
              promptTokens: capturedStreamUsage.promptTokens,
              completionTokens: capturedStreamUsage.completionTokens,
              billablePromptTokens: capturedStreamUsage.billablePromptTokens,
              cacheReadTokens: capturedStreamUsage.cacheReadTokens,
              cacheWriteTokens: capturedStreamUsage.cacheWriteTokens,
              cacheWrite5mTokens: capturedStreamUsage.cacheWrite5mTokens,
              cacheWrite1hTokens: capturedStreamUsage.cacheWrite1hTokens,
              reasoningTokens: capturedStreamUsage.reasoningTokens,
              promptIncludesCacheRead: capturedStreamUsage.promptIncludesCacheRead,
              completionIncludesReasoning: capturedStreamUsage.completionIncludesReasoning,
              providerUsage: capturedStreamUsage.providerUsage,
            });
            const streamTokens = totalTokensFromDisjoint(disjoint);
            let streamEstimate = costEstimate;
            if (
              streamEstimate &&
              options?.pricingCatalog &&
              typeof capturedStreamUsage.model === 'string' &&
              capturedStreamUsage.model.trim()
            ) {
              const execDecision = await options.pricingCatalog.resolve({
                resource: 'llm',
                providerKey: pricingProviderKeyForSettlement ?? '*',
                model: capturedStreamUsage.model.trim(),
              });
              if (execDecision.isPriced) {
                streamEstimate = { ...streamEstimate, pricingDecision: execDecision };
              }
            }
            const streamCostDetails = streamEstimate
              ? computeGatewaySettledCostDetails({
                  resource: 'llm',
                  response: {
                    model: capturedStreamUsage.model,
                    costUsd: capturedStreamUsage.costUsd,
                    usage: capturedStreamUsage,
                  },
                  estimate: streamEstimate,
                  fallbackInputTokens: disjoint.uncachedInputTokens,
                  fallbackOutputTokens: disjoint.visibleOutputTokens,
                })
              : { settledFemto: 0n };
            await settleAllActiveQuotaReservations(
              activeReservations,
              (entry) => (entry.metric === 'ai.cost_nano_usd' ? streamCostDetails.settledFemto : streamTokens),
              now(),
              logger,
              (entry) => {
                if (entry.metric !== 'ai.cost_nano_usd') {
                  return { usageStatus: 'verified' as const };
                }
                return {
                  usageStatus:
                    streamCostDetails.effectiveSource === 'fallback_max'
                      ? ('finalized_conservative_ceiling' as const)
                      : ('verified' as const),
                  ...(streamCostDetails.reportedProviderCostFemto !== undefined
                    ? { reportedProviderCostFemto: streamCostDetails.reportedProviderCostFemto }
                    : {}),
                };
              },
            );
          } else if (activeReservations.length > 0) {
            await markPendingReconciliationForReservations(
              activeReservations,
              'stream_completed_without_terminal_usage',
              now(),
            );
          }
          return reply;
        }

        // 8. Regular response
        if (activeReservations.length > 0) {
          const usage = resolved && typeof resolved === 'object' && 'usage' in resolved
            ? (resolved as { usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number } }).usage
            : undefined;
          const totalTokensFromResponse = usage
            ? (typeof usage.promptTokens === 'number' || typeof usage.completionTokens === 'number'
                ? BigInt((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0))
                : typeof usage.totalTokens === 'number'
                  ? BigInt(usage.totalTokens)
                  : undefined)
            : undefined;
          const actualUnits =
            totalTokensFromResponse ??
            (admission
              ? (admission.metric === 'storage.write_bytes' || admission.metric === 'vectorStore.write_ops'
                  ? admission.estimatedUnits
                  : BigInt(estimatedInputTokens))
              : BigInt(estimatedInputTokens));
          let execCostEstimate = costEstimate;
          if (
            execCostEstimate &&
            admission?.resource === 'llm' &&
            options?.pricingCatalog &&
            resolved &&
            typeof resolved === 'object' &&
            typeof (resolved as { model?: unknown }).model === 'string' &&
            (resolved as { model: string }).model.trim()
          ) {
            const actualModel = (resolved as { model: string }).model.trim();
            if (actualModel !== resolvedModelForSettlement) {
              const execDecision = await options.pricingCatalog.resolve({
                resource: 'llm',
                providerKey: pricingProviderKeyForSettlement ?? '*',
                model: actualModel,
              });
              if (execDecision.isPriced) {
                execCostEstimate = { ...execCostEstimate, pricingDecision: execDecision };
              }
            }
          }
          const settledCostDetails =
            execCostEstimate && (admission?.resource === 'llm' || admission?.resource === 'embeddings')
              ? computeGatewaySettledCostDetails({
                  resource: admission.resource,
                  response: resolved,
                  estimate: execCostEstimate,
                  fallbackInputTokens: estimatedInputTokens,
                })
              : { settledFemto: 0n };
          await settleAllActiveQuotaReservations(
            activeReservations,
            (entry) => (entry.metric === 'ai.cost_nano_usd' ? settledCostDetails.settledFemto : actualUnits),
            now(),
            undefined,
            (entry) => {
              if (entry.metric !== 'ai.cost_nano_usd') {
                return undefined;
              }
              return {
                ...(settledCostDetails.effectiveSource === 'fallback_max'
                  ? { usageStatus: 'finalized_conservative_ceiling' as const }
                  : {}),
                ...(settledCostDetails.reportedProviderCostFemto !== undefined
                  ? { reportedProviderCostFemto: settledCostDetails.reportedProviderCostFemto }
                  : {}),
              };
            },
          );
        }
        const durationMs = Date.now() - startTime;
        return reply.code(200).send(createUxSuccessResult(
          resolved === undefined ? null : resolved,
          { durationMs },
        ));
      } catch (err) {
        await finalizeFailedQuotaReservations(
          activeReservations,
          err,
          'platform_adapter_error',
          now(),
          { headersSent: reply.raw.headersSent, streamedBytes },
        );
        if (!reply.raw.headersSent && isQuotaExceededError(err)) {
          const envelope = err instanceof ErrorEnvelopeError ? err.envelope : err;
          return reply.code(429).send(createUxFailureResult(envelope));
        }
        if (!reply.raw.headersSent && err instanceof ErrorEnvelopeError) {
          const status = isErrorCode(err.envelope.code)
            ? (getCatalogEntry(err.envelope.code).httpStatus ?? 429)
            : 429;
          return reply.code(status).send(createUxFailureResult(err.envelope));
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
