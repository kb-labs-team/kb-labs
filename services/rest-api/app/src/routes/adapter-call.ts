import { withUxErrorResponses } from './route-schema.js';
/**
 * Internal adapter-call endpoint — reverse proxy for Workspace Agent.
 *
 * Receives adapter:call from Gateway (forwarded from Host via WS),
 * executes against platform services, returns result.
 *
 * Flow: Host → WS adapter:call → Gateway → HTTP POST here → platform.adapter.method()
 *
 * Security (ADR-0051 + ADR-0075 Rev 10):
 * - Auth: x-internal-secret (server-to-server, constant-time comparison)
 * - Authoritative server-side `BillingContext` resolved strictly via
 *   `resolveExecutionBillingContext(executionRequestId)` — wire-supplied
 *   `context.userId` / `context.namespaceId` are NEVER trusted for billing.
 *   In secured mode, missing `executionRequestId`, missing/null lookup, or
 *   mismatched `hostId` fails closed with `403 KB_AUTH_FORBIDDEN` and 0 calls.
 * - Adapter allowlist enforced (AdapterNameSchema)
 * - Method allowlist per adapter (AdapterRegistry)
 * - Governed adapters (`llm`, `embeddings`, `vectorStore`, `storage`) routed
 *   through `QuotaGovernanceEngine` when configured/available.
 * - Legacy KV `$50/day` / `500k tokens` budget guard and `inMemoryBudgetCounters`
 *   are retired.
 *
 * @see ADR-0051: Bidirectional Gateway Protocol
 * @see ADR-0075: Hierarchical Adapter Quotas, Budgets, and Metering
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { platform } from '@kb-labs/core-runtime';
import {
  ErrorEnvelopeError,
  QuotaGovernanceEngine,
  computeHardInputCeilingFemto,
  getCatalogEntry,
  isErrorCode,
  isQuotaExceededError,
  parseExactDecimalToFemtoUsd,
  resolveEmbeddingFemtoRate,
  resolveLlmFemtoRates,
  type BillingContext,
  type QuotaMetric,
  type QuotaResource,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';
import { isConfirmedZeroLiabilityError } from '@kb-labs/core-retry';
import { AdapterNameSchema, type AdapterName } from '@kb-labs/gateway-contracts';
import { getPlatformQuotaMetadata } from '@kb-labs/plugin-runtime';
import { sendAuthError } from '@kb-labs/shared-http';
import { restDomainOperationMetrics } from '../middleware/metrics.js';
import { isSecuredRestMode } from './operator-authorization.js';

class AdapterScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterScopeError';
  }
}

export type ResolvedExecutionBillingContext = BillingContext & {
  /** Optional host binding verified against wire-supplied `context.hostId`. */
  hostId?: string;
};

export interface AdapterCallRouteOptions {
  /** Explicit secured mode override (defaults to `isSecuredRestMode()`). */
  authEnabled?: boolean;
  /** Explicit mode override (`'secured'` | `'local'`). */
  mode?: 'local' | 'secured';
  /**
   * Authoritative server-side billing context resolver keyed by
   * `executionRequestId`. Required in secured mode; fail-closed otherwise.
   */
  resolveExecutionBillingContext?: (
    executionRequestId: string,
  ) => Promise<ResolvedExecutionBillingContext | null> | ResolvedExecutionBillingContext | null;
  /** Optional `QuotaGovernanceEngine` instance; defaults to `platform.documentDatabase` when available. */
  quotaEngine?: QuotaGovernanceEngine;
  /** Optional authoritative installation ID override. */
  installationId?: string;
  /** Optional model pricing configuration override. */
  pricingConfig?: UsagePricingConfig;
  /** Override internal secret check (defaults to `process.env.GATEWAY_INTERNAL_SECRET`). */
  internalSecret?: string;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

function createRestQuotaEngine(now?: () => number): QuotaGovernanceEngine | undefined {
  const platformView = platform as {
    documentDatabase?: IDocumentDatabase;
    kvStore?: IKVStore;
    logger?: typeof platform.logger;
  };
  if (!platformView.documentDatabase) {
    return undefined;
  }
  return new QuotaGovernanceEngine({
    docs: platformView.documentDatabase,
    kv: platformView.kvStore,
    logger: platformView.logger,
    now,
    volatileKv: !platformView.kvStore,
  });
}

function estimateUtf8Bytes(value: unknown, seen = new WeakSet<object>()): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8');
  }
  if (value === null || typeof value !== 'object') {
    return 0;
  }
  if (seen.has(value)) {
    return 0;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) {
      total += estimateUtf8Bytes(item, seen);
    }
    return total;
  }
  let total = 0;
  for (const entry of Object.values(value)) {
    total += estimateUtf8Bytes(entry, seen);
  }
  return total;
}

function parseProviderCostFemtoUsd(rawCost: unknown): bigint | undefined {
  if (typeof rawCost === 'string') {
    const trimmed = rawCost.trim();
    if (!trimmed) {
      return undefined;
    }
    try {
      return parseExactDecimalToFemtoUsd(trimmed, { maxFractionalDigits: 15, allowZero: true });
    } catch {
      return undefined;
    }
  }
  if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) {
    try {
      return parseExactDecimalToFemtoUsd(rawCost.toFixed(15), {
        maxFractionalDigits: 15,
        allowZero: true,
      });
    } catch {
      return undefined;
    }
  }
  return undefined;
}

interface AdapterQuotaAdmission {
  resource: QuotaResource;
  metric: QuotaMetric;
  estimatedUnits: bigint;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  serializedRequest: string;
  messageCount: number;
  model?: string;
}

function inferAdapterCallQuota(
  adapter: string,
  method: string,
  args: unknown[],
): AdapterQuotaAdmission | null {
  if (adapter === 'llm') {
    let extraInput = '';
    let maxOutputTokens = 2048;
    let model: string | undefined;
    if (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])) {
      const opts = args[1] as Record<string, unknown>;
      if (typeof opts.systemPrompt === 'string') {
        extraInput = opts.systemPrompt;
      }
      if (typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0) {
        maxOutputTokens = Math.ceil(opts.maxTokens);
      }
      if (typeof opts.model === 'string') {
        model = opts.model;
      }
    }
    const serializedRequest = JSON.stringify({ prompt: args[0] ?? '', systemPrompt: extraInput });
    const estimatedInputTokens = Math.max(1, estimateUtf8Bytes(args[0]) + Buffer.byteLength(extraInput, 'utf8'));
    return {
      resource: 'llm',
      metric: 'llm.tokens',
      estimatedUnits: BigInt(estimatedInputTokens + maxOutputTokens),
      estimatedInputTokens,
      maxOutputTokens,
      serializedRequest,
      messageCount: Array.isArray(args[0]) ? args[0].length : 1,
      model,
    };
  }
  if (adapter === 'embeddings') {
    const serializedRequest = typeof args[0] === 'string' ? args[0] : JSON.stringify(args[0] ?? '');
    const estimatedInputTokens = Math.max(1, estimateUtf8Bytes(args[0]));
    // Ignore caller-supplied args[1].model for billing (P2-4); resolve from server adapter only.
    return {
      resource: 'embeddings',
      metric: 'embeddings.tokens',
      estimatedUnits: BigInt(estimatedInputTokens),
      estimatedInputTokens,
      maxOutputTokens: 0,
      serializedRequest,
      messageCount: Array.isArray(args[0]) ? args[0].length : 1,
    };
  }
  if (adapter === 'vectorStore' && method === 'upsert') {
    const items = Array.isArray(args[0]) ? args[0].length : 1;
    return {
      resource: 'vectorStore',
      metric: 'vectorStore.write_ops',
      estimatedUnits: BigInt(Math.max(1, items)),
      estimatedInputTokens: 0,
      maxOutputTokens: 0,
      serializedRequest: '',
      messageCount: 0,
    };
  }
  if (adapter === 'storage' && method === 'write') {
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
    };
  }
  return null;
}

function internalSecretMatches(expected: string, received: string | undefined): boolean {
  if (!received) { return false; }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const receivedDigest = createHash('sha256').update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function scopeHostCacheKey(namespaceId: string, hostId: string, rawKey: unknown): string {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new AdapterScopeError('Cache key must be a non-empty string');
  }
  if (rawKey.includes('\0')) {
    throw new AdapterScopeError('Cache key contains disallowed null byte');
  }
  if (rawKey.startsWith('auth:') || rawKey.startsWith('sys__')) {
    throw new AdapterScopeError('Cache key uses a reserved prefix');
  }
  return `v1/host-ns:${encodeURIComponent(namespaceId)}/host:${encodeURIComponent(hostId)}/${rawKey}`;
}

function scopeHostStoragePath(namespaceId: string, hostId: string, rawPath: unknown): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new AdapterScopeError('Storage path must be a non-empty string');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new AdapterScopeError('Storage path contains disallowed characters');
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new AdapterScopeError('Storage path traversal is not allowed');
  }
  const trimmedPath = rawPath.replace(/^\/+/, '');
  if (!trimmedPath) {
    throw new AdapterScopeError('Storage path must not be empty');
  }
  return `v1/host-ns_${encodeURIComponent(namespaceId)}/host_${encodeURIComponent(hostId)}/${trimmedPath}`;
}

// ── Adapter Registry ──

interface CallableLlmAdapter {
  complete(...args: unknown[]): Promise<unknown>;
}

interface CallableVectorStoreAdapter {
  search(...args: unknown[]): Promise<unknown>;
}

interface CallableEmbeddingsAdapter {
  embed(...args: unknown[]): Promise<unknown>;
}

interface CallableStorageAdapter {
  read(...args: unknown[]): Promise<unknown>;
  write(...args: unknown[]): Promise<unknown>;
}

interface AdapterMethodEntry {
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  execute: (args: unknown[], context: AdapterCallContext, effectiveNamespaceId: string) => Promise<unknown>;
}

interface AdapterCallContext {
  namespaceId: string;
  hostId: string;
  workspaceId?: string;
  environmentId?: string;
  executionRequestId?: string;
  userId?: string;
  sessionId?: string;
}

class AdapterRegistry {
  private methods = new Map<string, AdapterMethodEntry>();

  register(
    adapter: AdapterName,
    method: string,
    entry: AdapterMethodEntry,
  ): void {
    this.methods.set(`${adapter}.${method}`, entry);
  }

  get(adapter: string, method: string): AdapterMethodEntry | undefined {
    return this.methods.get(`${adapter}.${method}`);
  }

  has(adapter: string, method: string): boolean {
    return this.methods.has(`${adapter}.${method}`);
  }
}

// ── Request schema ──

const VerifiedBillingSchema = z.object({
  installationId: z.string().min(1),
  mode: z.enum(['local', 'secured']),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  subjectKind: z.enum(['user', 'automation', 'app', 'service', 'system']),
  subjectId: z.string().min(1),
  credentialKind: z.string().min(1),
  credentialId: z.string().min(1),
  executingPluginId: z.string().min(1),
  executionId: z.string().min(1),
  operationId: z.string().min(1),
  fundingClass: z.enum(['caller', 'platform_system']),
  settlementOwner: z.boolean(),
});

const AdapterCallRequestSchema = z.object({
  requestId: z.string(),
  adapter: AdapterNameSchema,
  method: z.string(),
  args: z.array(z.unknown()),
  context: z.object({
    namespaceId: z.string(),
    hostId: z.string(),
    workspaceId: z.string().optional(),
    environmentId: z.string().optional(),
    executionRequestId: z.string().optional(),
    userId: z.string().optional(),
    sessionId: z.string().optional(),
  }),
  /** Gateway-propagated authoritative billing context (accepted only with valid x-internal-secret, P1-D). */
  verifiedBilling: VerifiedBillingSchema.optional(),
});

// ── Registry initialization ──

function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();

  // LLM
  registry.register('llm', 'complete', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args) => {
      const llm = platform.getAdapter<CallableLlmAdapter>('llm');
      if (!llm) { throw new Error('LLM adapter not available'); }
      return llm.complete(...args);
    },
  });

  // Cache
  registry.register('cache', 'get', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown().nullable(),
    execute: async (args, context, effectiveNamespaceId) =>
      platform.cache.get(scopeHostCacheKey(effectiveNamespaceId, context.hostId, args[0])),
  });

  registry.register('cache', 'set', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context, effectiveNamespaceId) =>
      platform.cache.set(
        scopeHostCacheKey(effectiveNamespaceId, context.hostId, args[0]),
        args[1],
        args[2] as number | undefined,
      ),
  });

  registry.register('cache', 'delete', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context, effectiveNamespaceId) =>
      platform.cache.delete(scopeHostCacheKey(effectiveNamespaceId, context.hostId, args[0])),
  });

  // VectorStore
  registry.register('vectorStore', 'search', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args, context, effectiveNamespaceId) => {
      const vs = platform.getAdapter<CallableVectorStoreAdapter>('vectorStore');
      if (!vs) { throw new Error('VectorStore adapter not available'); }
      const namespace = `v1/host-ns:${encodeURIComponent(effectiveNamespaceId)}/host:${encodeURIComponent(context.hostId)}`;
      const query = args[0];
      const limit = typeof args[1] === 'number' ? args[1] : 10;
      const filter = args[2] && typeof args[2] === 'object' && !Array.isArray(args[2])
        ? { ...(args[2] as Record<string, unknown>), _kbNamespace: namespace }
        : { _kbNamespace: namespace };
      return vs.search(query, limit, filter, namespace);
    },
  });

  // Embeddings
  registry.register('embeddings', 'embed', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args) => {
      const emb = platform.getAdapter<CallableEmbeddingsAdapter>('embeddings');
      if (!emb) { throw new Error('Embeddings adapter not available'); }
      return emb.embed(...args);
    },
  });

  // Storage
  registry.register('storage', 'read', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args, context, effectiveNamespaceId) => {
      const storage = platform.getAdapter<CallableStorageAdapter>('storage');
      if (!storage) { throw new Error('Storage adapter not available'); }
      const scopedPath = scopeHostStoragePath(effectiveNamespaceId, context.hostId, args[0]);
      return storage.read(scopedPath, ...args.slice(1));
    },
  });

  registry.register('storage', 'write', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context, effectiveNamespaceId) => {
      const storage = platform.getAdapter<CallableStorageAdapter>('storage');
      if (!storage) { throw new Error('Storage adapter not available'); }
      const scopedPath = scopeHostStoragePath(effectiveNamespaceId, context.hostId, args[0]);
      return storage.write(scopedPath, ...args.slice(1));
    },
  });

  return registry;
}

// ── Route registration ──

export async function registerAdapterCallRoutes(
  server: Pick<FastifyInstance, 'post'>,
  options?: AdapterCallRouteOptions,
): Promise<void> {
  const registry = createAdapterRegistry();
  const internalSecret = options?.internalSecret ?? process.env.GATEWAY_INTERNAL_SECRET;
  const now = options?.now ?? Date.now;
  const logger = platform.logger.child({ layer: 'rest', route: 'adapter-call' });

  server.post('/api/v1/internal/adapter-call', { config: { uxFixture: { validResult: 'error-envelope' } }, schema: {
    querystring: { type: 'object', additionalProperties: false },
    body: { type: 'object', properties: {
      requestId: { type: 'string', minLength: 1 }, adapter: { enum: ['llm', 'cache', 'vectorStore', 'embeddings', 'storage', 'state'] }, method: { type: 'string', minLength: 1 }, args: { type: 'array', items: {} },
      context: { type: 'object', properties: { namespaceId: { type: 'string' }, hostId: { type: 'string' }, workspaceId: { type: 'string' }, environmentId: { type: 'string' }, executionRequestId: { type: 'string' }, userId: { type: 'string' }, sessionId: { type: 'string' } }, required: ['namespaceId', 'hostId'], additionalProperties: false },
      verifiedBilling: { type: 'object', additionalProperties: true },
    }, required: ['requestId', 'adapter', 'method', 'args', 'context'], additionalProperties: false },
    response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, result: {} }, required: ['ok', 'result'], additionalProperties: false } }),
  } }, async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    // 1. Auth: x-internal-secret (constant-time comparison)
    const provided = typeof request.headers['x-internal-secret'] === 'string'
      ? request.headers['x-internal-secret']
      : undefined;
    if (!internalSecret || !internalSecretMatches(internalSecret, provided)) {
      return sendAuthError(reply, 403, undefined, 'The internal secret was invalid.');
    }

    // 2. Parse & validate request
    const parsed = AdapterCallRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.message, retryable: false } });
    }

    const { requestId, adapter, method, args, context, verifiedBilling } = parsed.data;
    const startMs = Date.now();
    const securedMode = options?.mode ? options.mode === 'secured' : (options?.authEnabled ?? isSecuredRestMode());

    // 3. Resolve authoritative server-side BillingContext — never trust wire context.userId / context.namespaceId.
    let authoritativeBilling: BillingContext | null = null;
    const acceptedVerifiedBilling =
      verifiedBilling &&
      context.executionRequestId?.trim() &&
      verifiedBilling.executionId === context.executionRequestId.trim() &&
      verifiedBilling.tenantId === context.namespaceId
        ? verifiedBilling
        : null;
    if (securedMode) {
      const executionRequestId = context.executionRequestId?.trim();
      if (!executionRequestId || (!options?.resolveExecutionBillingContext && !acceptedVerifiedBilling)) {
        logger.warn('Adapter call rejected: missing authoritative execution billing context', {
          requestId,
          adapter,
          method,
          hostId: context.hostId,
          hasExecutionRequestId: Boolean(executionRequestId),
          hasResolver: Boolean(options?.resolveExecutionBillingContext),
        });
        return sendAuthError(
          reply,
          403,
          undefined,
          'Missing or unresolved execution billing context for adapter call in secured mode.',
        );
      }

      const resolved = options?.resolveExecutionBillingContext
        ? await options.resolveExecutionBillingContext(executionRequestId)
        : null;
      if (resolved) {
        if (resolved.hostId !== undefined && resolved.hostId !== context.hostId) {
          logger.warn('Adapter call rejected: execution billing context hostId mismatch', {
            requestId,
            adapter,
            method,
            hostId: context.hostId,
            expectedHostId: resolved.hostId,
            executionRequestId,
          });
          return sendAuthError(
            reply,
            403,
            undefined,
            'Execution billing context host binding does not match caller hostId.',
          );
        }
        const { hostId: _hostId, ...billingFields } = resolved;
        authoritativeBilling = { ...billingFields, operationId: requestId };
      } else if (acceptedVerifiedBilling) {
        authoritativeBilling = { ...acceptedVerifiedBilling, operationId: requestId };
      } else {
        logger.warn('Adapter call rejected: execution billing context lookup returned null', {
          requestId,
          adapter,
          method,
          hostId: context.hostId,
          executionRequestId,
        });
        return sendAuthError(
          reply,
          403,
          undefined,
          'Execution billing context could not be resolved for this adapter call.',
        );
      }
    } else if (context.executionRequestId && options?.resolveExecutionBillingContext) {
      const resolved = await options.resolveExecutionBillingContext(context.executionRequestId);
      if (resolved && (resolved.hostId === undefined || resolved.hostId === context.hostId)) {
        const { hostId: _hostId, ...billingFields } = resolved;
        authoritativeBilling = { ...billingFields, operationId: requestId };
      } else if (acceptedVerifiedBilling) {
        authoritativeBilling = { ...acceptedVerifiedBilling, operationId: requestId };
      }
    } else if (acceptedVerifiedBilling) {
      authoritativeBilling = { ...acceptedVerifiedBilling, operationId: requestId };
    }

    // 4. Check registry
    const entry = registry.get(adapter as string, method);
    if (!entry) {
      logger.warn('Adapter call rejected', { requestId, adapter, method, hostId: context.hostId });
      return sendAuthError(reply, 403, undefined, `Method not allowed: ${adapter}.${method}`);
    }

    const effectiveNamespaceId = authoritativeBilling?.tenantId ?? context.namespaceId;
    const effectiveBilling: BillingContext | null =
      authoritativeBilling && options?.installationId
        ? { ...authoritativeBilling, installationId: options.installationId }
        : authoritativeBilling;
    const quotaEngine = options?.quotaEngine ?? createRestQuotaEngine(now);
    const quotaAdmission = inferAdapterCallQuota(adapter, method, args);

    // 5. Execute (routed through QuotaGovernanceEngine when configured/available)
    interface HeldAdapterReservation {
      reservationId: string;
      ownerEpoch: number;
      activeAttemptEpoch: number;
      metric: QuotaMetric;
      dispatched: boolean;
      holdFemto: bigint;
      fallbackFemtoPerToken?: bigint;
    }
    const reservations: HeldAdapterReservation[] = [];
    let resolvedLlmRates: Extract<ReturnType<typeof resolveLlmFemtoRates>, { isPriced: true }> | undefined;
    let resolvedEmbeddingRate: bigint | undefined;

    try {
      if (quotaEngine && quotaAdmission && effectiveBilling) {
        const rawAdapterForModel = platform.getAdapter<{ model?: unknown; getModel?: () => unknown }>(adapter);
        const adapterConfiguredModel =
          typeof rawAdapterForModel?.model === 'string' && rawAdapterForModel.model.trim()
            ? rawAdapterForModel.model.trim()
            : typeof rawAdapterForModel?.getModel === 'function'
              ? (() => {
                  const m = rawAdapterForModel.getModel!();
                  return typeof m === 'string' && m.trim() ? m.trim() : undefined;
                })()
              : undefined;
        const platformMeta = getPlatformQuotaMetadata(platform as object);
        // For embeddings, trust only the server-configured adapter model (P2-4).
        const resolvedModel =
          quotaAdmission.resource === 'embeddings'
            ? (adapterConfiguredModel ?? platformMeta?.embeddingsModel)
            : (quotaAdmission.model ?? adapterConfiguredModel ?? platformMeta?.llmModel);

        if (quotaAdmission.resource === 'llm') {
          await quotaEngine.enforceMatchingPerCallLimits({
            billing: effectiveBilling,
            resource: 'llm',
            metric: 'llm.max_tokens_per_request',
            value: quotaAdmission.estimatedUnits,
            nowMs: now(),
          });
          await quotaEngine.enforceMatchingBurstLimits({
            billing: effectiveBilling,
            resource: 'llm',
            metric: 'llm.rpm',
            cost: 1,
            nowMs: now(),
          });
        } else if (quotaAdmission.resource === 'embeddings') {
          const batchSize = Array.isArray(args[0]) ? args[0].length : 1;
          await quotaEngine.enforceMatchingPerCallLimits({
            billing: effectiveBilling,
            resource: 'embeddings',
            metric: 'embeddings.max_batch_items',
            value: BigInt(batchSize),
            nowMs: now(),
          });
          await quotaEngine.enforceMatchingBurstLimits({
            billing: effectiveBilling,
            resource: 'embeddings',
            metric: 'embeddings.rpm',
            cost: 1,
            nowMs: now(),
          });
        } else if (quotaAdmission.resource === 'vectorStore') {
          const batchSize = Array.isArray(args[0]) ? args[0].length : 1;
          await quotaEngine.enforceMatchingPerCallLimits({
            billing: effectiveBilling,
            resource: 'vectorStore',
            metric: 'vectorStore.max_upsert_batch',
            value: BigInt(batchSize),
            nowMs: now(),
          });
          await quotaEngine.enforceMatchingBurstLimits({
            billing: effectiveBilling,
            resource: 'vectorStore',
            metric: 'vectorStore.write_ops_per_min',
            cost: batchSize,
            nowMs: now(),
          });
        } else if (quotaAdmission.resource === 'storage') {
          await quotaEngine.enforceMatchingPerCallLimits({
            billing: effectiveBilling,
            resource: 'storage',
            metric: 'storage.max_object_bytes',
            value: quotaAdmission.estimatedUnits,
            nowMs: now(),
          });
        }

        const admittedPrimary = await quotaEngine.admitAndReserve({
          billing: effectiveBilling,
          resource: quotaAdmission.resource,
          metric: quotaAdmission.metric,
          requestedHoldFemto: quotaAdmission.estimatedUnits,
          pricingRevision: 'rest-adapter-call-v1',
          model: resolvedModel,
          nowMs: now(),
        });
        if (admittedPrimary.reservation) {
          reservations.push({
            reservationId: admittedPrimary.reservation.reservationId,
            ownerEpoch: admittedPrimary.reservation.ownerEpoch,
            activeAttemptEpoch: admittedPrimary.reservation.activeAttemptEpoch,
            metric: quotaAdmission.metric,
            dispatched: false,
            holdFemto: BigInt(admittedPrimary.reservation.requestedHoldFemto),
          });
        }

        if (quotaAdmission.resource === 'llm' || quotaAdmission.resource === 'embeddings') {
          let isPriced = false;
          let costHoldFemto = 0n;
          let fallbackHoldTokens: number | undefined;
          const effectivePricingConfig =
            options?.pricingConfig ?? getPlatformQuotaMetadata(platform as object)?.usagePricing;

          if (quotaAdmission.resource === 'llm') {
            const rates = resolveLlmFemtoRates(resolvedModel, effectivePricingConfig);
            if (rates.isPriced) {
              isPriced = true;
              resolvedLlmRates = rates;
              costHoldFemto = computeHardInputCeilingFemto({
                model: resolvedModel ?? 'unknown',
                rates: {
                  uncachedInputFemtoPerToken: rates.uncachedInputFemtoPerToken,
                  visibleOutputFemtoPerToken: rates.visibleOutputFemtoPerToken,
                  ...(rates.cacheReadFemtoPerToken !== undefined
                    ? { cacheReadFemtoPerToken: rates.cacheReadFemtoPerToken }
                    : {}),
                },
                canonicalSerializedRequest: quotaAdmission.serializedRequest,
                messageCount: quotaAdmission.messageCount,
                pinnedMaxTokens: quotaAdmission.maxOutputTokens,
              }).totalCeilingFemto;
            } else {
              fallbackHoldTokens =
                quotaAdmission.estimatedInputTokens +
                64 * (quotaAdmission.messageCount + 1) +
                quotaAdmission.maxOutputTokens;
            }
          } else {
            const embRate = resolveEmbeddingFemtoRate(resolvedModel, effectivePricingConfig);
            if (embRate.isPriced) {
              isPriced = true;
              resolvedEmbeddingRate = embRate.costFemtoPerToken;
              costHoldFemto =
                BigInt(quotaAdmission.estimatedInputTokens) * embRate.costFemtoPerToken;
            } else {
              fallbackHoldTokens = quotaAdmission.estimatedInputTokens;
            }
          }

          const admittedCost = await quotaEngine.admitAndReserve({
            billing: effectiveBilling,
            resource: quotaAdmission.resource,
            metric: 'ai.cost_nano_usd',
            requestedHoldFemto: costHoldFemto,
            pricingRevision: 'rest-adapter-call-v1',
            model: resolvedModel,
            isPriced,
            ...(fallbackHoldTokens !== undefined ? { fallbackHoldTokens } : {}),
            nowMs: now(),
          });
          if (admittedCost.reservation) {
            reservations.push({
              reservationId: admittedCost.reservation.reservationId,
              ownerEpoch: admittedCost.reservation.ownerEpoch,
              activeAttemptEpoch: admittedCost.reservation.activeAttemptEpoch,
              metric: 'ai.cost_nano_usd',
              dispatched: false,
              holdFemto: BigInt(admittedCost.reservation.requestedHoldFemto),
              ...(admittedCost.fallbackFemtoPerToken !== undefined
                ? { fallbackFemtoPerToken: admittedCost.fallbackFemtoPerToken }
                : {}),
            });
          }
        }

        for (const r of reservations) {
          const dispatched = await quotaEngine.authorizeDispatchAttempt({
            reservationId: r.reservationId,
            expectedOwnerEpoch: r.ownerEpoch,
            expectedAttemptEpoch: r.activeAttemptEpoch,
            nowMs: now(),
          });
          r.ownerEpoch = dispatched.ownerEpoch;
          r.activeAttemptEpoch = dispatched.activeAttemptEpoch;
          r.dispatched = true;
        }
      }

      // Pin maxTokens and retry fence on forwarded LLM calls to match reserved ceiling (P1-C + R3 P2-4).
      const forwardedArgs =
        adapter === 'llm' && quotaAdmission
          ? (() => {
              const nextArgs = [...args];
              const existingOpts =
                nextArgs[1] && typeof nextArgs[1] === 'object' && !Array.isArray(nextArgs[1])
                  ? (nextArgs[1] as Record<string, unknown>)
                  : {};
              nextArgs[1] = {
                ...existingOpts,
                maxTokens: quotaAdmission.maxOutputTokens,
                ...(quotaEngine && reservations.length > 0
                  ? {
                      requireZeroLiabilityForRetry: true,
                      beforeUpstreamAttempt: async (attempt: number) => {
                        if (attempt > 1) {
                          for (const r of reservations) {
                            const updated = await quotaEngine.authorizeDispatchAttempt({
                              reservationId: r.reservationId,
                              expectedOwnerEpoch: r.ownerEpoch,
                              expectedAttemptEpoch: r.activeAttemptEpoch,
                              isRetry: true,
                              nowMs: now(),
                            });
                            r.ownerEpoch = updated.ownerEpoch;
                            r.activeAttemptEpoch = updated.activeAttemptEpoch;
                            r.dispatched = true;
                          }
                        }
                      },
                    }
                  : {}),
              };
              return nextArgs;
            })()
          : args;

      const operation = `adapter.call.${adapter}.${method}`;
      const result = await restDomainOperationMetrics.observeOperation(operation, async () =>
        entry.execute(forwardedArgs, context, effectiveNamespaceId),
      );

      if (quotaEngine && reservations.length > 0 && quotaAdmission) {
        const resObj =
          result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined;
        const usage =
          resObj?.usage && typeof resObj.usage === 'object'
            ? (resObj.usage as {
                promptTokens?: number;
                completionTokens?: number;
                cacheReadTokens?: number;
                totalTokens?: number;
              })
            : undefined;
        const settledUnits = usage
          ? (typeof usage.promptTokens === 'number' || typeof usage.completionTokens === 'number'
              ? BigInt((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0))
              : typeof usage.totalTokens === 'number'
                ? BigInt(usage.totalTokens)
                : BigInt(quotaAdmission.estimatedInputTokens))
          : quotaAdmission.metric === 'storage.write_bytes' || quotaAdmission.metric === 'vectorStore.write_ops'
            ? quotaAdmission.estimatedUnits
            : BigInt(quotaAdmission.estimatedInputTokens);

        const costEntry = reservations.find((r) => r.metric === 'ai.cost_nano_usd');
        const costFallbackRate = costEntry?.fallbackFemtoPerToken;
        const explicitCostFemto = parseProviderCostFemtoUsd(resObj?.costUsd);
        let settledCostFemto = explicitCostFemto ?? 0n;
        let usedFallbackRate = false;
        if (explicitCostFemto === undefined) {
          if (resolvedLlmRates) {
            const promptTok = Math.max(0, usage?.promptTokens ?? quotaAdmission.estimatedInputTokens);
            const compTok = Math.max(0, usage?.completionTokens ?? 0);
            const cachedTok = Math.max(0, Math.min(promptTok, usage?.cacheReadTokens ?? 0));
            const cacheRate =
              resolvedLlmRates.cacheReadFemtoPerToken ?? resolvedLlmRates.uncachedInputFemtoPerToken;
            settledCostFemto =
              BigInt(promptTok - cachedTok) * resolvedLlmRates.uncachedInputFemtoPerToken +
              BigInt(cachedTok) * cacheRate +
              BigInt(compTok) * resolvedLlmRates.visibleOutputFemtoPerToken;
          } else if (resolvedEmbeddingRate !== undefined) {
            const totalTok = Math.max(
              0,
              typeof resObj?.totalTokens === 'number'
                ? resObj.totalTokens
                : (usage?.totalTokens ?? quotaAdmission.estimatedInputTokens),
            );
            settledCostFemto = BigInt(totalTok) * resolvedEmbeddingRate;
          } else if (costFallbackRate !== undefined && costFallbackRate > 0n) {
            usedFallbackRate = true;
            settledCostFemto =
              settledUnits > 0n
                ? settledUnits * costFallbackRate
                : (costEntry?.holdFemto ?? 0n);
          }
        }

        for (const r of reservations) {
          const settledFemto = r.metric === 'ai.cost_nano_usd' ? settledCostFemto : settledUnits;
          try {
            await quotaEngine.settleReservation({
              reservationId: r.reservationId,
              expectedState: 'dispatched',
              expectedOwnerEpoch: r.ownerEpoch,
              expectedAttemptEpoch: r.activeAttemptEpoch,
              settledFemto: settledFemto >= 0n ? settledFemto : 0n,
              ...(usedFallbackRate && r.metric === 'ai.cost_nano_usd'
                ? { usageStatus: 'finalized_conservative_ceiling' as const }
                : {}),
              nowMs: now(),
            });
          } catch (settleErr) {
            logger.warn('Adapter call quota settlement failed after upstream success; returning result', {
              requestId,
              reservationId: r.reservationId,
              metric: r.metric,
              error: settleErr instanceof Error ? settleErr.message : String(settleErr),
            });
            await quotaEngine
              .markPendingReconciliation(
                r.reservationId,
                r.activeAttemptEpoch,
                settleErr instanceof Error ? settleErr.message : 'post_call_settlement_failed',
                now(),
              )
              .catch(() => {});
          }
        }
      }

      const latencyMs = Date.now() - startMs;
      logger.info('Adapter call success', {
        requestId,
        adapter,
        method,
        hostId: context.hostId,
        tenantId: effectiveNamespaceId,
        latencyMs,
      });

      return { ok: true, result: result ?? null };
    } catch (err) {
      if (quotaEngine && reservations.length > 0) {
        const zeroLiability = isConfirmedZeroLiabilityError(err);
        for (const r of reservations) {
          if (!r.dispatched || zeroLiability) {
            await quotaEngine.releaseZeroLiability(
              r.reservationId,
              r.activeAttemptEpoch,
              'adapter_call_failed',
              now(),
            );
          } else {
            await quotaEngine.markPendingReconciliation(
              r.reservationId,
              r.activeAttemptEpoch,
              'adapter_call_failed_ambiguous',
              now(),
            );
          }
        }
      }
      if (isQuotaExceededError(err)) {
        const envelope = err instanceof ErrorEnvelopeError ? err.envelope : err;
        logger.warn('Adapter call rejected by QuotaGovernanceEngine', {
          requestId,
          adapter,
          method,
          hostId: context.hostId,
          tenantId: effectiveNamespaceId,
          code: envelope.code,
        });
        return reply.code(429).send({ ok: false, error: envelope });
      }
      if (err instanceof ErrorEnvelopeError) {
        const status = isErrorCode(err.envelope.code)
          ? (getCatalogEntry(err.envelope.code).httpStatus ?? 500)
          : 500;
        logger.warn('Adapter call rejected by quota/authorization envelope', {
          requestId,
          adapter,
          method,
          hostId: context.hostId,
          code: err.envelope.code,
          status,
        });
        return reply.code(status).send({ ok: false, error: err.envelope });
      }
      if (err instanceof AdapterScopeError) {
        logger.warn('Adapter call rejected by scope policy', { requestId, adapter, method, hostId: context.hostId, reason: err.message });
        return sendAuthError(reply, 403, undefined, err.message);
      }
      const latencyMs = Date.now() - startMs;
      const message = err instanceof Error ? err.message : String(err);

      logger.error('Adapter call failed', err instanceof Error ? err : undefined, { requestId, adapter, method, hostId: context.hostId, latencyMs });

      return reply.code(500).send({
        ok: false,
        error: { code: 'ADAPTER_ERROR', message, retryable: false },
      });
    }
  });
}
