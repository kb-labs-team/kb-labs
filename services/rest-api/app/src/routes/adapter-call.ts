import { withUxErrorResponses } from './route-schema.js';
/**
 * Internal adapter-call endpoint — reverse proxy for Workspace Agent.
 *
 * Receives adapter:call from Gateway (forwarded from Host via WS),
 * executes against platform services, returns result.
 *
 * Flow: Host → WS adapter:call → Gateway → HTTP POST here → platform.adapter.method()
 *
 * Security:
 * - Auth: x-internal-secret (server-to-server, same as /internal/dispatch)
 * - Adapter allowlist enforced (AdapterNameSchema)
 * - Method allowlist per adapter (AdapterRegistry)
 * - Zod validation on input/output
 * - Audit logging on every call
 *
 * @see ADR-0051: Bidirectional Gateway Protocol
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { platform } from '@kb-labs/core-runtime';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import { AdapterNameSchema, type AdapterName } from '@kb-labs/gateway-contracts';
import { sendAuthError } from '@kb-labs/shared-http';
import { restDomainOperationMetrics } from '../middleware/metrics.js';

class AdapterScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterScopeError';
  }
}

class AdapterBudgetError extends Error {
  readonly statusCode = 429;
  readonly code = 'KB_RUNTIME_RATE_LIMITED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AdapterBudgetError';
  }
}

const DEFAULT_LLM_MAX_TOKENS_PER_REQUEST = 16_384;
const DEFAULT_LLM_TENANT_RPM = 60;
const DEFAULT_LLM_TENANT_DAILY_MAX_TOKENS = 500_000;
const DEFAULT_LLM_GLOBAL_DAILY_MAX_TOKENS = 5_000_000;
const DEFAULT_LLM_GLOBAL_DAILY_SPEND_CAP_USD = 50;
const DEFAULT_LLM_COST_PER_1K_TOKENS_USD = 0.01;
const MINUTE_TTL_MS = 120_000;
const DAY_TTL_MS = 2 * 86_400_000;

interface CounterEntry {
  value: number;
  expiresAt: number;
}

const inMemoryBudgetCounters = new Map<string, CounterEntry>();

function parsePositiveEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function estimateTextChars(value: unknown, seen = new WeakSet<object>()): number {
  if (typeof value === 'string') {
    return value.length;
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
      total += estimateTextChars(item, seen);
    }
    return total;
  }
  let total = 0;
  for (const entry of Object.values(value)) {
    total += estimateTextChars(entry, seen);
  }
  return total;
}

function estimateRequestedTokens(
  adapter: 'llm' | 'embeddings',
  args: unknown[],
  maxTokensPerRequest: number,
): number {
  const promptChars = estimateTextChars(args[0]);
  let maxOutputTokens = 0;
  if (adapter === 'llm' && args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])) {
    const opts = args[1] as Record<string, unknown>;
    if (typeof opts.systemPrompt === 'string') {
      maxOutputTokens += Math.ceil(opts.systemPrompt.length / 4);
    }
    if (typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0) {
      if (opts.maxTokens > maxTokensPerRequest) {
        throw new AdapterBudgetError(
          `Requested maxTokens (${opts.maxTokens}) exceeds KB_LLM_MAX_TOKENS_PER_REQUEST (${maxTokensPerRequest}).`,
        );
      }
      maxOutputTokens += Math.ceil(opts.maxTokens);
    }
  }
  const estimated = Math.max(1, Math.ceil(promptChars / 4) + maxOutputTokens);
  if (estimated > maxTokensPerRequest) {
    throw new AdapterBudgetError(
      `Estimated tokens (${estimated}) exceed KB_LLM_MAX_TOKENS_PER_REQUEST (${maxTokensPerRequest}).`,
    );
  }
  return estimated;
}

interface AtomicKvStore {
  incr(key: string, delta?: number, options?: { ttlMs?: number }): Promise<number>;
}

async function atomicBudgetIncr(key: string, delta: number, ttlMs: number): Promise<number> {
  const kvStore = (platform as unknown as { kvStore?: Partial<AtomicKvStore> }).kvStore;
  if (kvStore && typeof kvStore.incr === 'function') {
    return kvStore.incr(key, delta, { ttlMs });
  }
  const now = Date.now();
  const existing = inMemoryBudgetCounters.get(key);
  const current = existing && existing.expiresAt > now ? existing.value : 0;
  const next = Math.max(0, current + delta);
  inMemoryBudgetCounters.set(key, { value: next, expiresAt: now + ttlMs });
  return next;
}

async function enforceLlmBudget(
  adapter: 'llm' | 'embeddings',
  context: AdapterCallContext,
  args: unknown[],
): Promise<void> {
  if (!process.env.GATEWAY_INTERNAL_SECRET) {
    return;
  }

  const maxTokensPerRequest = parsePositiveEnvNumber('KB_LLM_MAX_TOKENS_PER_REQUEST', DEFAULT_LLM_MAX_TOKENS_PER_REQUEST);
  const tenantRpmLimit = parsePositiveEnvNumber('KB_LLM_TENANT_RPM', DEFAULT_LLM_TENANT_RPM);
  const tenantDailyMaxTokens = parsePositiveEnvNumber('KB_LLM_TENANT_DAILY_MAX_TOKENS', DEFAULT_LLM_TENANT_DAILY_MAX_TOKENS);
  const globalDailyMaxTokens = parsePositiveEnvNumber('KB_LLM_GLOBAL_DAILY_MAX_TOKENS', DEFAULT_LLM_GLOBAL_DAILY_MAX_TOKENS);
  const globalDailySpendCapUsd = parsePositiveEnvNumber('KB_LLM_GLOBAL_DAILY_SPEND_CAP_USD', DEFAULT_LLM_GLOBAL_DAILY_SPEND_CAP_USD);
  const costPer1kUsd = parsePositiveEnvNumber('KB_LLM_COST_PER_1K_TOKENS_USD', DEFAULT_LLM_COST_PER_1K_TOKENS_USD);

  const estimatedTokens = estimateRequestedTokens(adapter, args, maxTokensPerRequest);
  const now = Date.now();
  const minuteBucket = Math.floor(now / 60_000);
  const dayBucket = new Date(now).toISOString().slice(0, 10);

  const tenantPrefix = `llm-budget:v1:t:${encodeURIComponent(context.namespaceId)}`;
  const globalPrefix = 'llm-budget:v1:global';
  const rpmKey = `${tenantPrefix}:rpm:${minuteBucket}`;
  const tenantTokKey = `${tenantPrefix}:tok:${dayBucket}`;
  const globalTokKey = `${globalPrefix}:tok:${dayBucket}`;
  const globalUsdKey = `${globalPrefix}:usd:${dayBucket}`;

  const rpmCount = await atomicBudgetIncr(rpmKey, 1, MINUTE_TTL_MS);
  if (rpmCount > tenantRpmLimit) {
    throw new AdapterBudgetError(`Tenant LLM/embeddings RPM limit exceeded (${tenantRpmLimit}/min).`);
  }

  const tenantTokens = await atomicBudgetIncr(tenantTokKey, estimatedTokens, DAY_TTL_MS);
  if (tenantTokens > tenantDailyMaxTokens) {
    await atomicBudgetIncr(tenantTokKey, -estimatedTokens, DAY_TTL_MS);
    throw new AdapterBudgetError(`Tenant daily LLM/embeddings token limit exceeded (${tenantDailyMaxTokens}).`);
  }

  const globalTokens = await atomicBudgetIncr(globalTokKey, estimatedTokens, DAY_TTL_MS);
  if (globalTokens > globalDailyMaxTokens) {
    await atomicBudgetIncr(tenantTokKey, -estimatedTokens, DAY_TTL_MS);
    await atomicBudgetIncr(globalTokKey, -estimatedTokens, DAY_TTL_MS);
    throw new AdapterBudgetError(`Global daily LLM/embeddings token limit exceeded (${globalDailyMaxTokens}).`);
  }

  const estimatedMicroUsd = Math.max(1, Math.ceil((estimatedTokens / 1000) * costPer1kUsd * 1_000_000));
  const spendCapMicroUsd = Math.floor(globalDailySpendCapUsd * 1_000_000);
  const globalMicroUsd = await atomicBudgetIncr(globalUsdKey, estimatedMicroUsd, DAY_TTL_MS);
  if (globalMicroUsd > spendCapMicroUsd) {
    await atomicBudgetIncr(tenantTokKey, -estimatedTokens, DAY_TTL_MS);
    await atomicBudgetIncr(globalTokKey, -estimatedTokens, DAY_TTL_MS);
    await atomicBudgetIncr(globalUsdKey, -estimatedMicroUsd, DAY_TTL_MS);
    throw new AdapterBudgetError(`Global daily LLM/embeddings spend cap exceeded ($${globalDailySpendCapUsd}).`);
  }
}

function internalSecretMatches(expected: string, received: string | undefined): boolean {
  if (!received) { return false; }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const receivedDigest = createHash('sha256').update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function scopeHostCacheKey(context: AdapterCallContext, rawKey: unknown): string {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new AdapterScopeError('Cache key must be a non-empty string');
  }
  if (rawKey.includes('\0')) {
    throw new AdapterScopeError('Cache key contains disallowed null byte');
  }
  if (rawKey.startsWith('auth:') || rawKey.startsWith('sys__')) {
    throw new AdapterScopeError('Cache key uses a reserved prefix');
  }
  return `v1/host-ns:${encodeURIComponent(context.namespaceId)}/host:${encodeURIComponent(context.hostId)}/${rawKey}`;
}

function scopeHostStoragePath(context: AdapterCallContext, rawPath: unknown): string {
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
  return `v1/host-ns_${encodeURIComponent(context.namespaceId)}/host_${encodeURIComponent(context.hostId)}/${trimmedPath}`;
}

// ── Adapter Registry ──

interface AdapterMethodEntry {
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  execute: (args: unknown[], context: AdapterCallContext) => Promise<unknown>;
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
});

// ── Registry initialization ──

function createAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();

  // LLM
  registry.register('llm', 'complete', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args, context) => {
      await enforceLlmBudget('llm', context, args);
      const llm = platform.getAdapter<any>('llm');
      if (!llm) { throw new Error('LLM adapter not available'); }
      return llm.complete(...args);
    },
  });

  // Cache
  registry.register('cache', 'get', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown().nullable(),
    execute: async (args, context) => platform.cache.get(scopeHostCacheKey(context, args[0])),
  });

  registry.register('cache', 'set', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context) => platform.cache.set(scopeHostCacheKey(context, args[0]), args[1], args[2] as number | undefined),
  });

  registry.register('cache', 'delete', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context) => platform.cache.delete(scopeHostCacheKey(context, args[0])),
  });

  // VectorStore
  registry.register('vectorStore', 'search', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args, context) => {
      const vs = platform.getAdapter<any>('vectorStore');
      if (!vs) { throw new Error('VectorStore adapter not available'); }
      const namespace = `v1/host-ns:${encodeURIComponent(context.namespaceId)}/host:${encodeURIComponent(context.hostId)}`;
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
    execute: async (args, context) => {
      await enforceLlmBudget('embeddings', context, args);
      const emb = platform.getAdapter<any>('embeddings');
      if (!emb) { throw new Error('Embeddings adapter not available'); }
      return emb.embed(...args);
    },
  });

  // Storage
  registry.register('storage', 'read', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.unknown(),
    execute: async (args, context) => {
      const storage = platform.getAdapter<any>('storage');
      if (!storage) { throw new Error('Storage adapter not available'); }
      const scopedPath = scopeHostStoragePath(context, args[0]);
      return storage.read(scopedPath, ...args.slice(1));
    },
  });

  registry.register('storage', 'write', {
    inputSchema: z.array(z.unknown()),
    outputSchema: z.void(),
    execute: async (args, context) => {
      const storage = platform.getAdapter<any>('storage');
      if (!storage) { throw new Error('Storage adapter not available'); }
      const scopedPath = scopeHostStoragePath(context, args[0]);
      return storage.write(scopedPath, ...args.slice(1));
    },
  });

  return registry;
}

// ── Route registration ──

export async function registerAdapterCallRoutes(
  server: Pick<FastifyInstance, 'post'>,
): Promise<void> {
  const registry = createAdapterRegistry();
  const internalSecret = process.env.GATEWAY_INTERNAL_SECRET;
  const logger = platform.logger.child({ layer: 'rest', route: 'adapter-call' });

  server.post('/api/v1/internal/adapter-call', { config: { uxFixture: { validResult: 'error-envelope' } }, schema: {
    querystring: { type: 'object', additionalProperties: false },
    body: { type: 'object', properties: {
      requestId: { type: 'string', minLength: 1 }, adapter: { enum: ['llm', 'cache', 'vectorStore', 'embeddings', 'storage', 'state'] }, method: { type: 'string', minLength: 1 }, args: { type: 'array', items: {} },
      context: { type: 'object', properties: { namespaceId: { type: 'string' }, hostId: { type: 'string' }, workspaceId: { type: 'string' }, environmentId: { type: 'string' }, executionRequestId: { type: 'string' }, userId: { type: 'string' }, sessionId: { type: 'string' } }, required: ['namespaceId', 'hostId'], additionalProperties: false },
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

    const { requestId, adapter, method, args, context } = parsed.data;
    const startMs = Date.now();

    // 3. Check registry
    const entry = registry.get(adapter as string, method);
    if (!entry) {
      logger.warn('Adapter call rejected', { requestId, adapter, method, hostId: context.hostId });
      return sendAuthError(reply, 403, undefined, `Method not allowed: ${adapter}.${method}`);
    }

    // 4. Execute
    try {
      const operation = `adapter.call.${adapter}.${method}`;
      const result = await restDomainOperationMetrics.observeOperation(operation, async () =>
        entry.execute(args, context),
      );
      const latencyMs = Date.now() - startMs;

      logger.info('Adapter call success', { requestId, adapter, method, hostId: context.hostId, latencyMs });

      return { ok: true, result: result ?? null };
    } catch (err) {
      if (err instanceof AdapterBudgetError) {
        logger.warn('Adapter call rejected by LLM budget guard', { requestId, adapter, method, hostId: context.hostId, namespaceId: context.namespaceId, reason: err.message });
        return reply.code(429).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RATE_LIMITED', {
            message: err.message,
            details: { retryAfter: '60s' },
          }),
        });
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
