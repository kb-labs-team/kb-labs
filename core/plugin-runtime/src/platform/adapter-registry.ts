import type { UsagePricingConfig, IPluginAnalytics } from '@kb-labs/core-platform';
import {
  calculateExactPricingChargeFemto,
  validateAnalyticsReadQuery,
  isBoundPluginAnalytics,
} from '@kb-labs/core-platform';
/**
 * Adapter Registry — single source of truth for the platform adapter pipeline.
 *
 * Every adapter that exists in PlatformServices must have exactly one entry here.
 * TypeScript enforces exhaustiveness at compile time via `satisfies`.
 *
 * Pipeline per adapter (left → right):
 *   raw → [routerFactory] → [resourceBrokerFactory] → [governance] → plugin
 */

import type {
  PlatformServices,
  PluginServices,
  PermissionSpec,
  VectorRecord,
  VectorFilter,
  LLMAdapter,
  EmbeddingsAdapter,
  VectorStoreAdapter,
  CacheAdapter,
  StorageAdapter,
} from '@kb-labs/plugin-contracts';
import {
  PermissionError,
  isReservedEventNamespace,
  matchesEventTopic,
} from '@kb-labs/plugin-contracts';
import type { INotifier, ILLM, ILLMRouter, IEmbeddings, IVectorStore, IAnalytics, ILogger, PIIRedactionConfig, LogQuery, LogRecord } from '@kb-labs/core-platform';
import {
  AnalyticsLLM,
  AnalyticsEmbeddings,
  createPIIRedactionLLM,
  isQuotaExceededError,
  parseExactDecimalToFemtoUsd,
  resolveEmbeddingFemtoRate,
} from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import {
  createQueuedLLM,
  createQueuedEmbeddings,
  createQueuedVectorStore,
} from '@kb-labs/core-resource-broker';
import { LLMRouter, type LLMRouterConfig } from '@kb-labs/llm-router';
import {
  CacheProxy,
  LLMProxy,
  EmbeddingsProxy,
  VectorStoreProxy,
  StorageProxy,
  DocumentDatabaseProxy,
  KVStoreProxy,
  ConfigProxy,
  EventBusProxy,
  McpProxy,
  NotifierProxy,
} from '@kb-labs/core-ipc';
import type { AdapterDescriptor, AdapterMiddlewareFn } from './middleware.js';
import { wrapDocumentDatabase, wrapKVStore } from './database-governance.js';
import { getMcpClientFactory, wrapMcpClient } from './mcp-governance.js';
import {
  DEFAULT_CACHE_MAX_VALUE_BYTES,
  DEFAULT_EMBEDDINGS_MAX_BATCH_ITEMS,
  DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES,
  DEFAULT_EVENT_BUS_PUBLISHES_PER_MIN,
  DEFAULT_STORAGE_MAX_OBJECT_BYTES,
  DEFAULT_VECTOR_STORE_MAX_UPSERT_BATCH,
  QuotaByteCountingTransform,
  enforceBatchItemLimit,
  enforceByteLimit,
  measureCanonicalJsonBytes,
  runWithNotifierQuota,
  runWithQuotaReservation,
  inferAdapterProviderKey,
  wrapLlmWithQuota,
  type QuotaStreamLimitCandidate,
} from './quota-binding.js';
import {
  encodeScopeSegment,
  formatCacheScopePrefix,
  formatStorageScopePrefix,
} from './execution-scope.js';

// ─── Shared helpers ─────────────────────────────────────────────────────────

/** Create a denied stub that throws PermissionError on any property access. */
function createDeniedService<T>(serviceName: string, pluginId: string): T {
  return new Proxy({} as object, {
    get() {
      throw new PermissionError(`Platform service '${serviceName}' access denied`, { plugin: pluginId, permission: `platform.${serviceName}` });
    },
  }) as unknown as T;
}

// ─── Governance wrap functions ───────────────────────────────────────────────

const wrapLogger: AdapterMiddlewareFn<PlatformServices['logger']> = (adapter, ctx) =>
  adapter.child({ plugin: ctx.pluginId });

const wrapLlm: AdapterMiddlewareFn<LLMAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.llm) {
    return createDeniedService<LLMAdapter>('llm', ctx.pluginId);
  }

  if (ctx.quotaEngine && ctx.billing) {
    const inferredProvider = inferAdapterProviderKey(adapter);
    return wrapLlmWithQuota(adapter, {
      ...(ctx.llmQuotaOptions ?? {}),
      ...(!ctx.llmQuotaOptions?.provider && inferredProvider ? { provider: inferredProvider } : {}),
      ...(ctx.usagePricing && !ctx.llmQuotaOptions?.analyticsPricing
        ? { analyticsPricing: ctx.usagePricing }
        : {}),
      engine: ctx.quotaEngine,
      billing: ctx.billing,
      permissions: ctx.permissions,
      pluginId: ctx.pluginId,
    });
  }

  const allowedModels =
    typeof ctx.permissions.platform.llm === 'object'
      ? (ctx.permissions.platform.llm as { models?: string[] }).models
      : undefined;

  if (allowedModels !== undefined && allowedModels.length === 0) {
    throw new PermissionError(
      'LLM model allowlist is empty; no models permitted',
      { plugin: ctx.pluginId, permission: 'platform.llm' },
    );
  }

  const enforceAndPinModel = <T extends { model?: string }>(options: T | undefined): T | undefined => {
    if (!allowedModels) {
      return options;
    }
    if (options?.model) {
      if (options.model === 'default' || !allowedModels.includes(options.model)) {
        throw new PermissionError(
          `LLM model '${options.model}' not allowed. Permitted: ${allowedModels.join(', ')}`,
          { plugin: ctx.pluginId, permission: 'platform.llm' },
        );
      }
      return options;
    }
    return { ...(options ?? ({} as T)), model: allowedModels[0] };
  };

  const router = adapter as LLMAdapter & Partial<ILLMRouter>;
  const wrapped: LLMAdapter & Partial<ILLMRouter> = {
    complete: async (prompt, options) => {
      const effectiveOptions = enforceAndPinModel(options);
      return adapter.complete(prompt, effectiveOptions);
    },
    stream: async function* (prompt, options) {
      const effectiveOptions = enforceAndPinModel(options);
      yield* adapter.stream(prompt, effectiveOptions);
    },
    ...(adapter.getProtocolCapabilities
      ? {
          getProtocolCapabilities: (options) => adapter.getProtocolCapabilities!(options),
        }
      : {}),
    ...(adapter.chatWithTools
      ? {
          chatWithTools: async (messages, options) => {
            const effectiveOptions = enforceAndPinModel(options) ?? options;
            return adapter.chatWithTools!(messages, effectiveOptions);
          },
        }
      : {}),
    ...(typeof router.getConfiguredTier === 'function'
      ? { getConfiguredTier: () => router.getConfiguredTier!() }
      : {}),
    ...(typeof router.resolve === 'function'
      ? { resolve: (opts) => router.resolve!(opts) }
      : {}),
    ...(typeof router.hasCapability === 'function'
      ? { hasCapability: (cap) => router.hasCapability!(cap) }
      : {}),
    ...(typeof router.getCapabilities === 'function'
      ? { getCapabilities: () => router.getCapabilities!() }
      : {}),
    ...(typeof router.resolveAdapter === 'function'
      ? {
          resolveAdapter: async (opts) => {
            const resolved = await router.resolveAdapter!(opts);
            if (allowedModels && (resolved.model === 'default' || !allowedModels.includes(resolved.model))) {
              throw new PermissionError(
                `LLM model '${resolved.model}' not allowed. Permitted: ${allowedModels.join(', ')}`,
                { plugin: ctx.pluginId, permission: 'platform.llm' },
              );
            }
            return {
              ...resolved,
              adapter: wrapLlm(resolved.adapter, ctx),
            };
          },
        }
      : {}),
  };

  return wrapped;
};

function estimateEmbeddingsTokens(texts: readonly string[]): bigint {
  let bytes = 0;
  for (const text of texts) {
    bytes += Buffer.byteLength(text, 'utf8');
  }
  // True UTF-8 byte upper bound (P2-3), matching Gateway and LLM ceilings.
  return BigInt(Math.max(1, bytes));
}

function parseProviderCostFemto(costUsd: number | undefined, fallbackFemto: bigint): bigint {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
    return fallbackFemto;
  }
  return parseExactDecimalToFemtoUsd(costUsd.toFixed(15), {
    maxFractionalDigits: 15,
    allowZero: true,
  });
}

const wrapEmbeddings: AdapterMiddlewareFn<EmbeddingsAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.embeddings) {
    return createDeniedService<EmbeddingsAdapter>('embeddings', ctx.pluginId);
  }

  const maxBatchItems = ctx.embeddingsLimits?.maxBatchItems ?? DEFAULT_EMBEDDINGS_MAX_BATCH_ITEMS;
  const adapterModelCandidate = adapter as EmbeddingsAdapter & {
    readonly model?: string;
    getModel?: () => string;
  };

  const resolveEmbeddingsModel = (): string | undefined => {
    if (typeof adapterModelCandidate.model === 'string' && adapterModelCandidate.model.trim()) {
      return adapterModelCandidate.model;
    }
    if (typeof adapterModelCandidate.getModel === 'function') {
      const m = adapterModelCandidate.getModel();
      if (typeof m === 'string' && m.trim()) {
        return m;
      }
    }
    if (typeof ctx.embeddingsLimits?.model === 'string' && ctx.embeddingsLimits.model.trim()) {
      return ctx.embeddingsLimits.model.trim();
    }
    return undefined;
  };

  const runEmbeddingsWithQuota = async <T extends { totalTokens?: number; costUsd?: number }>(
    texts: string[],
    execute: () => Promise<T>,
  ): Promise<T> => {
    const engine = ctx.quotaEngine;
    const billing = ctx.billing;
    if (!engine || !billing || billing.fundingClass === 'platform_system') {
      return execute();
    }

    // Enforce KV-only burst limits across the full scope hierarchy (P1-F).
    await engine.enforceMatchingBurstLimits({
      billing,
      resource: 'embeddings',
      metric: 'embeddings.rpm',
      cost: 1,
      explicitLimit: ctx.embeddingsLimits?.rpm,
    });

    const estimatedTokens = estimateEmbeddingsTokens(texts);
    const model = resolveEmbeddingsModel();
    const explicitRate = ctx.embeddingsLimits?.costFemtoPerToken;
    const providerKey = inferAdapterProviderKey(adapter) ?? '*';
    const pricingCatalog = engine.getPricingCatalog(billing.installationId);
    const computeRateAndHold = (decision: typeof pricingDecision) => {
      const rate =
        explicitRate !== undefined
          ? { isPriced: true as const, pricingSource: 'config' as const, costFemtoPerToken: explicitRate }
          : decision
            ? decision.isPriced
              ? {
                  isPriced: true as const,
                  pricingSource: decision.source,
                  costFemtoPerToken: decision.isFree
                    ? 0n
                    : BigInt(decision.ratesFemto.uncachedInputFemtoPerToken),
                }
              : { isPriced: false as const, pricingSource: 'unknown' as const }
            : resolveEmbeddingFemtoRate(model, ctx.usagePricing);
      const hold = rate.isPriced ? estimatedTokens * rate.costFemtoPerToken : 0n;
      return { rate, hold };
    };
    let pricingDecision =
      explicitRate === undefined && model
        ? await pricingCatalog.resolve({
            resource: 'embeddings',
            providerKey,
            model,
          })
        : undefined;
    let { rate: resolvedRate, hold: estimatedCostFemto } = computeRateAndHold(pricingDecision);

    // Two-phase dual reservation: admit BOTH tokens & cost before dispatching either (P2-2).
    const tokAdmission = await engine.admitAndReserve({
      billing,
      resource: 'embeddings',
      metric: 'embeddings.tokens',
      requestedHoldFemto: estimatedTokens,
      pricingRevision: pricingDecision?.catalogRevision ?? 'builtin',
      ...(model ? { model } : {}),
    });

    let costAdmission: Awaited<ReturnType<typeof engine.admitAndReserve>>;
    try {
      let attempts = 0;
      while (true) {
        try {
          costAdmission = await engine.admitAndReserve({
            billing,
            resource: 'embeddings',
            metric: 'ai.cost_nano_usd',
            requestedHoldFemto: estimatedCostFemto,
            isPriced: resolvedRate.isPriced,
            pricingRevision: pricingDecision?.catalogRevision ?? resolvedRate.pricingSource,
            ...(pricingDecision ? { pricingDecision } : {}),
            ...(model ? { model } : {}),
            ...(providerKey !== '*' ? { provider: providerKey } : {}),
            ...(resolvedRate.isPriced ? {} : { fallbackHoldTokens: estimatedTokens }),
          });
          break;
        } catch (revErr) {
          const isRevConflict =
            revErr instanceof Error &&
            'envelope' in revErr &&
            (revErr as { envelope?: { code?: string } }).envelope?.code ===
              'KB_QUOTA_PRICING_REVISION_CONFLICT';
          if (isRevConflict && attempts < 2 && model) {
            attempts++;
            pricingDecision = await pricingCatalog.resolve({
              resource: 'embeddings',
              providerKey,
              model,
              forceRefresh: true,
            });
            ({ rate: resolvedRate, hold: estimatedCostFemto } = computeRateAndHold(pricingDecision));
            continue;
          }
          throw revErr;
        }
      }
    } catch (costErr) {
      if (tokAdmission.reservation) {
        await engine
          .releaseZeroLiability(
            tokAdmission.reservation.reservationId,
            tokAdmission.reservation.activeAttemptEpoch,
            costErr instanceof Error ? costErr.message : 'cost_admission_rejected',
          )
          .catch(() => {});
      }
      throw costErr;
    }

    const reservations = [
      ...(tokAdmission.reservation ? [{ kind: 'tokens' as const, res: tokAdmission.reservation }] : []),
      ...(costAdmission.reservation ? [{ kind: 'cost' as const, res: costAdmission.reservation }] : []),
    ];

    const state = reservations.map((r) => ({
      kind: r.kind,
      reservationId: r.res.reservationId,
      ownerEpoch: r.res.ownerEpoch,
      attemptEpoch: r.res.activeAttemptEpoch,
      holdFemto: BigInt(r.res.requestedHoldFemto),
      dispatched: false,
    }));

      let upstreamStarted = false;
      try {
        for (const s of state) {
          const d = await engine.authorizeDispatchAttempt({
            reservationId: s.reservationId,
            expectedOwnerEpoch: s.ownerEpoch,
            expectedAttemptEpoch: s.attemptEpoch,
            isRetry: false,
          });
          s.dispatched = true;
          s.ownerEpoch = d.ownerEpoch;
          s.attemptEpoch = d.activeAttemptEpoch;
        }

        upstreamStarted = true;
        const result = await execute();
      const actualTokens =
        result.totalTokens !== undefined ? BigInt(Math.max(0, result.totalTokens)) : estimatedTokens;
      const fallbackRate = costAdmission.fallbackFemtoPerToken;

      for (const s of state) {
        let settledFemto: bigint;
        let reportedProviderCostFemto: string | undefined;
        let usageStatus: 'verified' | 'finalized_conservative_ceiling' = 'verified';
        if (s.kind === 'tokens') {
          settledFemto = actualTokens;
        } else if (pricingDecision) {
          const calc = calculateExactPricingChargeFemto({
            decision: pricingDecision,
            embeddingTokens: actualTokens,
            providerCostUsd: result.costUsd as string | number | undefined,
          });
          reportedProviderCostFemto = calc.reportedProviderCostFemto;
          if (
            !pricingDecision.isPriced &&
            calc.effectiveSource !== 'provider' &&
            fallbackRate !== undefined &&
            fallbackRate > 0n
          ) {
            settledFemto = actualTokens * fallbackRate;
            usageStatus = 'finalized_conservative_ceiling';
          } else {
            settledFemto = calc.settledFemto;
            if (!pricingDecision.isPriced && calc.effectiveSource !== 'provider') {
              usageStatus = 'finalized_conservative_ceiling';
            }
          }
        } else {
          const fallbackFemto = resolvedRate.isPriced
            ? actualTokens * resolvedRate.costFemtoPerToken
            : fallbackRate !== undefined && fallbackRate > 0n
              ? actualTokens * fallbackRate
              : s.holdFemto;
          settledFemto = parseProviderCostFemto(result.costUsd, fallbackFemto);
          if (!resolvedRate.isPriced) {
            usageStatus = 'finalized_conservative_ceiling';
          }
        }
        try {
          await engine.settleReservation({
            reservationId: s.reservationId,
            expectedState: 'dispatched',
            expectedOwnerEpoch: s.ownerEpoch,
            expectedAttemptEpoch: s.attemptEpoch,
            settledFemto: settledFemto < 0n ? 0n : settledFemto,
            usageStatus,
            ...(reportedProviderCostFemto !== undefined ? { reportedProviderCostFemto } : {}),
          });
        } catch (settleErr) {
          await engine
            .markPendingReconciliation(
              s.reservationId,
              s.attemptEpoch,
              settleErr instanceof Error ? settleErr.message : 'post_call_settlement_failed',
            )
            .catch(() => {});
        }
      }
      return result;
    } catch (err) {
      for (const s of state) {
        if (!s.dispatched || !upstreamStarted) {
          await engine
            .releaseZeroLiability(
              s.reservationId,
              s.attemptEpoch,
              err instanceof Error ? err.message : 'pre_dispatch_error',
            )
            .catch(() => {});
        } else {
          await engine
            .markPendingReconciliation(
              s.reservationId,
              s.attemptEpoch,
              err instanceof Error ? err.message : 'post_dispatch_error',
            )
            .catch(() => {});
        }
      }
      throw err;
    }
  };

  const checkBatchSize = async (itemCount: number): Promise<void> => {
    if (ctx.quotaEngine && ctx.billing) {
      await ctx.quotaEngine.enforceMatchingPerCallLimits({
        billing: ctx.billing,
        resource: 'embeddings',
        metric: 'embeddings.max_batch_items',
        value: BigInt(itemCount),
        explicitLimit: BigInt(maxBatchItems),
        recoveryActions: ['reduce_batch_size', 'request_limit_increase'],
      });
      return;
    }
    enforceBatchItemLimit({
      resource: 'embeddings',
      metric: 'embeddings.max_batch_items',
      itemCount,
      limit: maxBatchItems,
      billing: ctx.billing,
    });
  };

  return {
    embed: async (text) => {
      await checkBatchSize(1);
      const usageResult = await runEmbeddingsWithQuota([text], async () => {
        if (adapter.embedWithUsage) {
          return adapter.embedWithUsage(text);
        }
        const vector = await adapter.embed(text);
        return { vectors: [vector] };
      });
      return usageResult.vectors[0] ?? [];
    },
    embedBatch: async (texts) => {
      await checkBatchSize(texts.length);
      if (texts.length === 0) {
        return [];
      }
      const usageResult = await runEmbeddingsWithQuota(texts, async () => {
        if (adapter.embedBatchWithUsage) {
          return adapter.embedBatchWithUsage(texts);
        }
        const vectors = await adapter.embedBatch(texts);
        return { vectors };
      });
      return usageResult.vectors;
    },
    ...(adapter.embedWithUsage
      ? {
          embedWithUsage: async (text) => {
            await checkBatchSize(1);
            return runEmbeddingsWithQuota([text], () => adapter.embedWithUsage!(text));
          },
        }
      : {}),
    ...(adapter.embedBatchWithUsage
      ? {
          embedBatchWithUsage: async (texts) => {
            await checkBatchSize(texts.length);
            if (texts.length === 0) {
              return { vectors: [], totalTokens: 0, costUsd: 0 };
            }
            return runEmbeddingsWithQuota(texts, () => adapter.embedBatchWithUsage!(texts));
          },
        }
      : {}),
    get dimensions() { return adapter.dimensions; },
    getDimensions: () => adapter.getDimensions(),
  };
};

const wrapVectorStore: AdapterMiddlewareFn<VectorStoreAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.vectorStore) {
    return createDeniedService<VectorStoreAdapter>('vectorStore', ctx.pluginId);
  }

  const rawPermission = ctx.permissions.platform.vectorStore;
  const allowedCollections: string[] | undefined =
    typeof rawPermission === 'object' && Array.isArray((rawPermission as { collections?: string[] }).collections)
      ? (rawPermission as { collections: string[] }).collections
      : undefined;

  const defaultNamespace: string | undefined =
    rawPermission === true || !allowedCollections || allowedCollections.length === 0
      ? undefined
      : allowedCollections[0];

  const scope = ctx.scope;

  const validateCallerNamespace = (ns?: string): string | undefined => {
    if (allowedCollections && allowedCollections.length > 0 && ns !== undefined) {
      const allowed = allowedCollections.some((entry) =>
        entry.endsWith(':') ? ns.startsWith(entry) : ns === entry,
      );
      if (!allowed) {
        throw new PermissionError(
          `VectorStore collection '${ns}' not allowed. Permitted: ${allowedCollections.join(', ')}`,
          { plugin: ctx.pluginId, permission: 'platform.vectorStore' },
        );
      }
      return ns;
    }
    return ns ?? defaultNamespace;
  };

  const resolveEffectiveNamespace = (ns?: string): string | undefined => {
    const chosen = validateCallerNamespace(ns);
    if (scope) {
      const colSegment = chosen !== undefined
        ? `col:${encodeScopeSegment(chosen)}`
        : `pl:${encodeScopeSegment(scope.principalId)}`;
      return `v1/t:${encodeScopeSegment(scope.tenantId)}/p:${encodeScopeSegment(scope.projectId)}/${colSegment}/`;
    }
    return chosen;
  };

  const prefixId = (id: string, effectiveNamespace: string | undefined): string => {
    if (!effectiveNamespace) { return id; }
    if (scope) { return `${effectiveNamespace}${id}`; }
    if (id.startsWith(effectiveNamespace)) { return id; }
    return `${effectiveNamespace}${id}`;
  };

  // Inverse of `prefixId`: results must round-trip the id the caller upserted,
  // otherwise consumers that correlate results by id (e.g. fusing vector hits
  // back to their source records) silently drop every result.
  const stripId = <T extends { id: string }>(r: T, effectiveNamespace: string | undefined): T =>
    effectiveNamespace && r.id.startsWith(effectiveNamespace)
      ? { ...r, id: r.id.slice(effectiveNamespace.length) }
      : r;

  const filterByNamespace = <T extends { metadata?: Record<string, unknown> }>(
    results: T[],
    effectiveNamespace: string | undefined,
  ): T[] => {
    if (!effectiveNamespace) { return results; }
    if (scope) {
      return results.filter((r) => r.metadata?.['_kbNamespace'] === effectiveNamespace);
    }
    return results.filter(
      (r) => !r.metadata?.['_kbNamespace'] || r.metadata['_kbNamespace'] === effectiveNamespace,
    );
  };

  const resolveCallNs = (ns?: string, effectiveNamespace?: string): string | undefined =>
    scope ? effectiveNamespace : ns;

  const maxUpsertBatch = ctx.vectorStoreLimits?.maxUpsertBatch ?? DEFAULT_VECTOR_STORE_MAX_UPSERT_BATCH;

  return {
    search: async (query: number[], limit: number, filter?: VectorFilter, ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      const results = await adapter.search(query, limit, filter, resolveCallNs(ns, effectiveNamespace));
      return filterByNamespace(results, effectiveNamespace).map((r) => stripId(r, effectiveNamespace));
    },
    upsert: async (vectors: VectorRecord[], ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      if (ctx.quotaEngine && ctx.billing) {
        await ctx.quotaEngine.enforceMatchingPerCallLimits({
          billing: ctx.billing,
          resource: 'vectorStore',
          metric: 'vectorStore.max_upsert_batch',
          value: BigInt(vectors.length),
          explicitLimit: BigInt(maxUpsertBatch),
          recoveryActions: ['reduce_batch_size', 'request_limit_increase'],
        });
      } else {
        enforceBatchItemLimit({
          resource: 'vectorStore',
          metric: 'vectorStore.max_upsert_batch',
          itemCount: vectors.length,
          limit: maxUpsertBatch,
          billing: ctx.billing,
        });
      }
      if (vectors.length === 0) {
        return adapter.upsert([], resolveCallNs(ns, effectiveNamespace));
      }

      const callNs = resolveCallNs(ns, effectiveNamespace);
      const prefixed = vectors.map((v) => ({
        ...v,
        id: prefixId(v.id, effectiveNamespace),
        metadata: effectiveNamespace ? { ...v.metadata, _kbNamespace: effectiveNamespace } : v.metadata,
      }));

      const engine = ctx.quotaEngine;
      const billing = ctx.billing;
      if (!engine || !billing || billing.fundingClass === 'platform_system') {
        return adapter.upsert(prefixed, callNs);
      }

      const writeOps = BigInt(vectors.length);
      // Enforce KV-only burst limits across the full scope hierarchy (P1-F).
      await engine.enforceMatchingBurstLimits({
        billing,
        resource: 'vectorStore',
        metric: 'vectorStore.write_ops_per_min',
        cost: vectors.length,
        explicitLimit: ctx.vectorStoreLimits?.writeOpsPerMin,
      });

      const uniqueIds = Array.from(new Set(prefixed.map((v) => v.id)));
      const appliedNewIds: string[] = [];
      try {
        for (const id of uniqueIds) {
          const writeRes = await engine.applyGaugeObjectWrite({
            billing,
            resource: 'vectorStore',
            metric: 'vectorStore.stored_vectors',
            objectKey: `${callNs ?? ''}\0${id}`,
            newSizeCanonical: 1n,
          });
          if (writeRes.deltaCanonical > 0n) {
            appliedNewIds.push(id);
          }
        }
        await runWithQuotaReservation({
          engine,
          billing,
          resource: 'vectorStore',
          metric: 'vectorStore.write_ops',
          requestedHoldFemto: writeOps,
          execute: () => adapter.upsert(prefixed, callNs),
        });
      } catch (err) {
        for (const id of appliedNewIds) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'vectorStore',
            metric: 'vectorStore.stored_vectors',
            objectKey: `${callNs ?? ''}\0${id}`,
            reason: 'vector_upsert_rollback',
          }).catch(() => {});
        }
        throw err;
      }
    },
    delete: async (ids: string[], ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      const callNs = resolveCallNs(ns, effectiveNamespace);
      const prefixedIds = ids.map((id) => prefixId(id, effectiveNamespace));
      // NEVER block delete on vectorStore!
      await adapter.delete(prefixedIds, callNs);
      const engine = ctx.quotaEngine;
      const billing = ctx.billing;
      if (engine && billing && billing.fundingClass !== 'platform_system' && prefixedIds.length > 0) {
        const uniqueIds = Array.from(new Set(prefixedIds));
        for (const id of uniqueIds) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'vectorStore',
            metric: 'vectorStore.stored_vectors',
            objectKey: `${callNs ?? ''}\0${id}`,
            reason: 'vector_delete',
          });
        }
      }
    },
    count: (ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      return adapter.count(resolveCallNs(ns, effectiveNamespace));
    },
    ...(adapter.get
      ? {
          get: async (ids: string[], ns?: string) => {
            const effectiveNamespace = resolveEffectiveNamespace(ns);
            const results = await adapter.get!(ids.map((id) => prefixId(id, effectiveNamespace)), resolveCallNs(ns, effectiveNamespace));
            return (scope ? filterByNamespace(results, effectiveNamespace) : results).map((r) => stripId(r, effectiveNamespace));
          },
        }
      : {}),
    ...(adapter.query
      ? {
          query: async (filter: VectorFilter, ns?: string) => {
            const effectiveNamespace = resolveEffectiveNamespace(ns);
            const results = await adapter.query!(filter, resolveCallNs(ns, effectiveNamespace));
            return filterByNamespace(results, effectiveNamespace).map((r) => stripId(r, effectiveNamespace));
          },
        }
      : {}),
  } as VectorStoreAdapter;
};

const RESERVED_CACHE_PREFIXES = ['auth:', 'sys__', 'host:token:', 'host:enrollment:'] as const;

const MAX_CACHE_CLEAR_PATTERN_LENGTH = 256;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const wrapCache: AdapterMiddlewareFn<CacheAdapter> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.cache;

  if (!perm) {return createDeniedService<CacheAdapter>('cache', ctx.pluginId);}

  const scopePrefix = ctx.scope ? formatCacheScopePrefix(ctx.scope) : undefined;

  const checkKey = (key: string) => {
    if (typeof key !== 'string' || key.length === 0 || key.includes('\0')) {
      throw new PermissionError(
        'Cache key must be a non-empty string without null bytes',
        { plugin: ctx.pluginId, permission: 'platform.cache' },
      );
    }
    if (ctx.scope || perm !== true) {
      if (RESERVED_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        throw new PermissionError(
          `Cache key '${key}' uses a reserved prefix`,
          { plugin: ctx.pluginId, permission: 'platform.cache' },
        );
      }
    }
    if (perm === true) {return;}
    const allowed = (perm as { namespaces?: string[] }).namespaces ?? [];
    if (!allowed.some((ns) => key.startsWith(ns))) {
      throw new PermissionError(
        `Cache key '${key}' not allowed. Permitted namespaces: ${allowed.join(', ')}`,
        { plugin: ctx.pluginId, permission: 'platform.cache' },
      );
    }
  };

  const toPhysical = (key: string): string => {
    checkKey(key);
    return scopePrefix ? `${scopePrefix}${key}` : key;
  };

  const maxValueBytes = ctx.cacheLimits?.maxValueBytes ?? DEFAULT_CACHE_MAX_VALUE_BYTES;
  const checkValueSize = async (value: unknown): Promise<void> => {
    const bytes = measureCanonicalJsonBytes(value);
    if (ctx.quotaEngine && ctx.billing) {
      await ctx.quotaEngine.enforceMatchingPerCallLimits({
        billing: ctx.billing,
        resource: 'cache',
        metric: 'cache.max_value_bytes',
        value: bytes,
        explicitLimit: maxValueBytes,
        recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
      });
      return;
    }
    enforceByteLimit({
      resource: 'cache',
      metric: 'cache.max_value_bytes',
      bytes,
      limit: maxValueBytes,
      billing: ctx.billing,
    });
  };

  return {
    get: async (key) => adapter.get(toPhysical(key)),
    set: async (key, value, ttl) => {
      const physical = toPhysical(key);
      await checkValueSize(value);
      return adapter.set(physical, value, ttl);
    },
    delete: async (key) => adapter.delete(toPhysical(key)),
    clear: async (pattern) => {
      if (perm !== true) {throw new PermissionError('Cache.clear() requires full cache permission', { plugin: ctx.pluginId, permission: 'platform.cache.clear' });}
      let safePattern: string | undefined;
      if (pattern !== undefined) {
        if (typeof pattern !== 'string' || pattern.length > MAX_CACHE_CLEAR_PATTERN_LENGTH || hasControlChar(pattern)) {
          throw new PermissionError(
            `Cache clear pattern is invalid or exceeds ${MAX_CACHE_CLEAR_PATTERN_LENGTH} characters`,
            { plugin: ctx.pluginId, permission: 'platform.cache.clear' },
          );
        }
        safePattern = pattern.replace(/\*+/g, '*');
      }
      return adapter.clear(scopePrefix ? `${scopePrefix}${safePattern ?? '*'}` : safePattern);
    },
    zadd: async (key, score, member) => {
      const physical = toPhysical(key);
      await checkValueSize(member);
      return adapter.zadd(physical, score, member);
    },
    zrangebyscore: async (key, min, max) => adapter.zrangebyscore(toPhysical(key), min, max),
    zrem: async (key, member) => adapter.zrem(toPhysical(key), member),
    setIfNotExists: async (key, value, ttl) => {
      const physical = toPhysical(key);
      await checkValueSize(value);
      return adapter.setIfNotExists(physical, value, ttl);
    },
    ...(adapter.refreshIfEquals
      ? {
          refreshIfEquals: async (key, expectedValue, ttl) =>
            adapter.refreshIfEquals!(toPhysical(key), expectedValue, ttl),
        }
      : {}),
    ...(adapter.deleteIfEquals
      ? {
          deleteIfEquals: async (key, expectedValue) =>
            adapter.deleteIfEquals!(toPhysical(key), expectedValue),
        }
      : {}),
    ...(adapter.replaceIfEquals
      ? {
          replaceIfEquals: async (key, expectedValue, nextValue, ttl) => {
            const physical = toPhysical(key);
            await checkValueSize(nextValue);
            return adapter.replaceIfEquals!(physical, expectedValue, nextValue, ttl);
          },
        }
      : {}),
  };
};

const wrapStorage: AdapterMiddlewareFn<StorageAdapter> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.storage;
  if (!perm) {return createDeniedService<StorageAdapter>('storage', ctx.pluginId);}

  const scopePrefix = ctx.scope ? formatStorageScopePrefix(ctx.scope) : undefined;

  const normalizeForSegmentCheck = (value: string): string =>
    value.replace(/^\/+/, '').replace(/\/+$/, '');

  const checkPath = (rawPath: string, allowEmpty = false) => {
    if (
      typeof rawPath !== 'string' ||
      rawPath.includes('\0') ||
      rawPath.includes('\\') ||
      rawPath.split('/').some((segment) => segment === '..' || segment === '.')
    ) {
      throw new PermissionError(
        `Storage path '${String(rawPath)}' is invalid or contains disallowed traversal`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
    const norm = normalizeForSegmentCheck(rawPath);
    if (!allowEmpty && norm.length === 0) {
      throw new PermissionError(
        `Storage path '${rawPath}' must refer to a non-empty key`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
    if (perm === true) {return;}
    const allowed = (perm as { paths?: string[] }).paths ?? [];
    const matched = allowed.some((base) => {
      const normBase = normalizeForSegmentCheck(base);
      if (normBase.length === 0) {
        return true;
      }
      return norm === normBase || norm.startsWith(`${normBase}/`);
    });
    if (!matched) {
      throw new PermissionError(
        `Storage path '${rawPath}' not allowed. Permitted paths: ${allowed.join(', ')}`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
  };

  const toPhysical = (rawPath: string, allowEmpty = false): string => {
    checkPath(rawPath, allowEmpty);
    return scopePrefix ? `${scopePrefix}${rawPath.replace(/^\/+/, '')}` : rawPath;
  };

  const stripListEntry = (entry: string, restoreSlash: boolean): string | null => {
    if (!scopePrefix) {
      return entry;
    }
    if (!entry.startsWith(scopePrefix)) {
      return null;
    }
    const stripped = entry.slice(scopePrefix.length);
    return restoreSlash ? `/${stripped}` : stripped;
  };

  const maxObjectBytes = ctx.storageLimits?.maxObjectBytes ?? DEFAULT_STORAGE_MAX_OBJECT_BYTES;

  const toStorageByteLength = (data: Buffer | Uint8Array | string): bigint => {
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      return BigInt(data.byteLength);
    }
    return BigInt(Buffer.byteLength(data, 'utf8'));
  };

  const getObjectSize = async (physical: string): Promise<bigint | undefined> => {
    if (typeof adapter.stat !== 'function') {
      return undefined;
    }
    const meta = await adapter.stat(physical);
    return meta ? BigInt(Math.max(0, meta.size)) : undefined;
  };

  const executeStorageWrite = async (
    physical: string,
    newSize: bigint,
    prevSize: bigint | undefined,
    performWrite: () => Promise<void>,
  ): Promise<void> => {
    const engine = ctx.quotaEngine;
    const billing = ctx.billing;
    if (engine && billing) {
      await engine.enforceMatchingPerCallLimits({
        billing,
        resource: 'storage',
        metric: 'storage.max_object_bytes',
        value: newSize,
        explicitLimit: maxObjectBytes,
        recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
      });
    } else {
      enforceByteLimit({
        resource: 'storage',
        metric: 'storage.max_object_bytes',
        bytes: newSize,
        limit: maxObjectBytes,
        billing: ctx.billing,
      });
    }

    if (!engine || !billing || billing.fundingClass === 'platform_system') {
      await performWrite();
      return;
    }

    const isShrink = prevSize !== undefined && newSize < prevSize && newSize <= maxObjectBytes;

    if (isShrink) {
      // Shrink overwrite is exempt from blocking by BOTH stored_bytes and write_bytes,
      // while still recording usage/delta durably.
      await performWrite();
      await engine.applyGaugeObjectWrite({
        billing,
        resource: 'storage',
        metric: 'storage.stored_bytes',
        objectKey: physical,
        newSizeCanonical: newSize,
      });
      try {
        await runWithQuotaReservation({
          engine,
          billing,
          resource: 'storage',
          metric: 'storage.write_bytes',
          requestedHoldFemto: newSize,
          execute: async () => {},
        });
      } catch (err) {
        if (!isQuotaExceededError(err)) {
          throw err;
        }
      }
      return;
    }

    const prevTracked = prevSize ?? 0n;
    const gaugeRes = await engine.applyGaugeObjectWrite({
      billing,
      resource: 'storage',
      metric: 'storage.stored_bytes',
      objectKey: physical,
      newSizeCanonical: newSize,
    });

    try {
      await runWithQuotaReservation({
        engine,
        billing,
        resource: 'storage',
        metric: 'storage.write_bytes',
        requestedHoldFemto: newSize,
        execute: performWrite,
      });
    } catch (err) {
      if (gaugeRes.deltaCanonical !== 0n) {
        await engine.applyGaugeObjectWrite({
          billing,
          resource: 'storage',
          metric: 'storage.stored_bytes',
          objectKey: physical,
          newSizeCanonical: prevTracked,
        }).catch(() => {});
      }
      throw err;
    }
  };

  return {
    read: async (path) => adapter.read(toPhysical(path, false)),
    write: async (path, data) => {
      const physical = toPhysical(path, false);
      const newSize = toStorageByteLength(data);
      enforceByteLimit({
        resource: 'storage',
        metric: 'storage.max_object_bytes',
        bytes: newSize,
        limit: maxObjectBytes,
        billing: ctx.billing,
      });
      const prevSize =
        ctx.quotaEngine && ctx.billing && ctx.billing.fundingClass !== 'platform_system'
          ? await getObjectSize(physical)
          : undefined;
      await executeStorageWrite(physical, newSize, prevSize, () => adapter.write(physical, data));
    },
    delete: async (path) => {
      const physical = toPhysical(path, false);
      // NEVER block delete on storage!
      await adapter.delete(physical);
      const engine = ctx.quotaEngine;
      const billing = ctx.billing;
      if (engine && billing && billing.fundingClass !== 'platform_system') {
        await engine.creditGaugeObjectDelete({
          installationId: billing.installationId,
          tenantId: billing.tenantId,
          projectId: billing.projectId,
          resource: 'storage',
          metric: 'storage.stored_bytes',
          objectKey: physical,
          reason: 'storage_delete',
        });
      }
    },
    exists: async (path) => adapter.exists(toPhysical(path, false)),
    list: async (prefix) => {
      const physicalPrefix = toPhysical(prefix, true);
      const entries = await adapter.list(physicalPrefix);
      if (!scopePrefix) {
        return entries;
      }
      const restoreSlash = prefix.startsWith('/');
      return entries
        .map((entry) => stripListEntry(entry, restoreSlash))
        .filter((entry): entry is string => entry !== null);
    },
    ...(adapter.writeIfNotExists
      ? {
          writeIfNotExists: async (path, data) => {
            const physical = toPhysical(path, false);
            const newSize = toStorageByteLength(data);
            enforceByteLimit({
              resource: 'storage',
              metric: 'storage.max_object_bytes',
              bytes: newSize,
              limit: maxObjectBytes,
              billing: ctx.billing,
            });
            const engine = ctx.quotaEngine;
            const billing = ctx.billing;
            if (!engine || !billing || billing.fundingClass === 'platform_system') {
              return adapter.writeIfNotExists!(physical, data);
            }
            const existingSize = await getObjectSize(physical);
            if (existingSize !== undefined) {
              // Existing key -> writeIfNotExists returns false (0 flow and 0 gauge).
              return adapter.writeIfNotExists!(physical, data);
            }
            const gaugeRes = await engine.applyGaugeObjectWrite({
              billing,
              resource: 'storage',
              metric: 'storage.stored_bytes',
              objectKey: physical,
              newSizeCanonical: newSize,
            });
            let created = false;
            try {
              const writeRes = await runWithQuotaReservation({
                engine,
                billing,
                resource: 'storage',
                metric: 'storage.write_bytes',
                requestedHoldFemto: newSize,
                computeSettledFemto: (ok) => (ok ? newSize : 0n),
                execute: () => adapter.writeIfNotExists!(physical, data),
              });
              created = writeRes.result;
            } catch (err) {
              if (gaugeRes.deltaCanonical > 0n) {
                await engine.creditGaugeObjectDelete({
                  installationId: billing.installationId,
                  tenantId: billing.tenantId,
                  projectId: billing.projectId,
                  resource: 'storage',
                  metric: 'storage.stored_bytes',
                  objectKey: physical,
                  reason: 'storage_write_if_not_exists_rollback',
                }).catch(() => {});
              }
              throw err;
            }
            if (!created && gaugeRes.deltaCanonical > 0n) {
              await engine.creditGaugeObjectDelete({
                installationId: billing.installationId,
                tenantId: billing.tenantId,
                projectId: billing.projectId,
                resource: 'storage',
                metric: 'storage.stored_bytes',
                objectKey: physical,
                reason: 'storage_write_if_not_exists_raced',
              }).catch(() => {});
            }
            return created;
          },
        }
      : {}),
    ...(adapter.stat
      ? {
          stat: async (path) => {
            const meta = await adapter.stat!(toPhysical(path, false));
            if (!meta || !scopePrefix) {
              return meta;
            }
            const stripped = stripListEntry(meta.path, path.startsWith('/'));
            return stripped === null ? null : { ...meta, path: stripped };
          },
        }
      : {}),
    ...(adapter.copy
      ? {
          copy: async (sourcePath, destPath) => {
            const physSrc = toPhysical(sourcePath, false);
            const physDst = toPhysical(destPath, false);
            // Self-copy is 0 flow and 0 gauge!
            if (physSrc === physDst) {
              return adapter.copy!(physSrc, physDst);
            }
            const engine = ctx.quotaEngine;
            const billing = ctx.billing;
            const srcSize = await getObjectSize(physSrc);
            if (srcSize !== undefined) {
              enforceByteLimit({
                resource: 'storage',
                metric: 'storage.max_object_bytes',
                bytes: srcSize,
                limit: maxObjectBytes,
                billing,
              });
            }
            if (!engine || !billing || billing.fundingClass === 'platform_system' || srcSize === undefined) {
              return adapter.copy!(physSrc, physDst);
            }
            const dstPrevSize = await getObjectSize(physDst);
            await executeStorageWrite(physDst, srcSize, dstPrevSize, () =>
              adapter.copy!(physSrc, physDst),
            );
          },
        }
      : {}),
    ...(adapter.move
      ? {
          move: async (sourcePath, destPath) => {
            const physSrc = toPhysical(sourcePath, false);
            const physDst = toPhysical(destPath, false);
            if (physSrc === physDst) {
              return adapter.move!(physSrc, physDst);
            }
            const engine = ctx.quotaEngine;
            const billing = ctx.billing;
            const srcSize = await getObjectSize(physSrc);
            if (srcSize !== undefined) {
              enforceByteLimit({
                resource: 'storage',
                metric: 'storage.max_object_bytes',
                bytes: srcSize,
                limit: maxObjectBytes,
                billing,
              });
            }
            const moveWithIntentAdapter = adapter as StorageAdapter & {
              moveWithIntent?: (
                src: string,
                dst: string,
                hooks: {
                  assertHeadroom?: (size: bigint) => Promise<void> | void;
                  onIntentChange: (intent: Record<string, unknown>) => Promise<void> | void;
                  onGaugeDelta?: (deltaBytes: bigint, reason: string) => Promise<void> | void;
                  onIncident?: (incident: Record<string, unknown>) => Promise<void> | void;
                },
              ) => Promise<unknown>;
            };
            if (
              engine &&
              billing &&
              billing.fundingClass !== 'platform_system' &&
              typeof moveWithIntentAdapter.moveWithIntent === 'function'
            ) {
              let dstRecordedSize = srcSize ?? 0n;
              let dstGaugeApplied = false;
              let srcDeleted = false;
              try {
                await moveWithIntentAdapter.moveWithIntent(physSrc, physDst, {
                  assertHeadroom: async (size) => {
                    await engine.applyGaugeObjectWrite({
                      billing,
                      resource: 'storage',
                      metric: 'storage.stored_bytes',
                      objectKey: physDst,
                      newSizeCanonical: size,
                    });
                    dstRecordedSize = size;
                    dstGaugeApplied = true;
                  },
                  onIntentChange: async () => {},
                  onGaugeDelta: async (_deltaBytes, reason) => {
                    if (reason === 'src_deleted') {
                      srcDeleted = true;
                      await engine.creditGaugeObjectDelete({
                        installationId: billing.installationId,
                        tenantId: billing.tenantId,
                        projectId: billing.projectId,
                        resource: 'storage',
                        metric: 'storage.stored_bytes',
                        objectKey: physSrc,
                        reason: 'storage_move_src',
                      });
                    } else if (reason === 'dst_committed' && dstRecordedSize > 0n) {
                      await engine.applyGaugeObjectWrite({
                        billing,
                        resource: 'storage',
                        metric: 'storage.stored_bytes',
                        objectKey: physDst,
                        newSizeCanonical: dstRecordedSize,
                      });
                      dstGaugeApplied = true;
                    }
                  },
                });
              } catch (err) {
                // Roll back destination gauge if move failed before deleting source (P2-8).
                if (dstGaugeApplied && !srcDeleted) {
                  await engine
                    .creditGaugeObjectDelete({
                      installationId: billing.installationId,
                      tenantId: billing.tenantId,
                      projectId: billing.projectId,
                      resource: 'storage',
                      metric: 'storage.stored_bytes',
                      objectKey: physDst,
                      reason: 'storage_move_dst_rollback',
                    })
                    .catch(() => {});
                }
                throw err;
              }
              return;
            }
            await adapter.move!(physSrc, physDst);
            if (engine && billing && billing.fundingClass !== 'platform_system') {
              if (srcSize !== undefined) {
                await engine.applyGaugeObjectWrite({
                  billing,
                  resource: 'storage',
                  metric: 'storage.stored_bytes',
                  objectKey: physDst,
                  newSizeCanonical: srcSize,
                });
              }
              await engine.creditGaugeObjectDelete({
                installationId: billing.installationId,
                tenantId: billing.tenantId,
                projectId: billing.projectId,
                resource: 'storage',
                metric: 'storage.stored_bytes',
                objectKey: physSrc,
                reason: 'storage_move_src',
              });
            }
          },
        }
      : {}),
    ...(adapter.listWithMetadata
      ? {
          listWithMetadata: async (prefix) => {
            const physicalPrefix = toPhysical(prefix, true);
            const entries = await adapter.listWithMetadata!(physicalPrefix);
            if (!scopePrefix) {
              return entries;
            }
            const restoreSlash = prefix.startsWith('/');
            return entries.flatMap((entry) => {
              const stripped = stripListEntry(entry.path, restoreSlash);
              return stripped === null ? [] : [{ ...entry, path: stripped }];
            });
          },
        }
      : {}),
    ...(adapter.readStream
      ? {
          readStream: async (path) => adapter.readStream!(toPhysical(path, false)),
        }
      : {}),
    ...(adapter.writeStream
      ? {
          writeStream: async (path, stream) => {
            const physical = toPhysical(path, false);
            const engine = ctx.quotaEngine;
            const billing = ctx.billing;
            const candidates: QuotaStreamLimitCandidate[] = [
              { limit: maxObjectBytes, metric: 'storage.max_object_bytes', window: 'per_call' },
            ];
            let prevSize: bigint | undefined;
            if (engine && billing && billing.fundingClass !== 'platform_system') {
              prevSize = await getObjectSize(physical);
              const status = await engine.getCallerStatus({ billing, resource: 'storage' });
              for (const item of status.items) {
                if (item.mode !== 'hard') {
                  continue;
                }
                if (
                  item.available !== undefined &&
                  (item.metric === 'storage.stored_bytes' || item.metric === 'storage.write_bytes')
                ) {
                  candidates.push({
                    limit: BigInt(item.available),
                    metric: item.metric,
                    window: item.window,
                  });
                } else if (
                  item.metric === 'storage.max_object_bytes' &&
                  item.effectiveLimit !== undefined
                ) {
                  candidates.push({
                    limit: BigInt(item.effectiveLimit),
                    metric: item.metric,
                    window: item.window,
                  });
                }
              }
            }
            const counting = new QuotaByteCountingTransform({
              candidates,
              billing,
              resource: 'storage',
            });
            stream.on('error', (err) => {
              counting.destroy(err);
            });
            const piped = stream.pipe(counting);
            await adapter.writeStream!(physical, piped);

            if (engine && billing && billing.fundingClass !== 'platform_system') {
              const written = counting.totalBytes;
              await executeStorageWrite(physical, written, prevSize, async () => {});
            }
          },
        }
      : {}),
  };
};

const wrapEventBus: AdapterMiddlewareFn<PlatformServices['eventBus']> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.events;
  if (ctx.scope?.actorType === 'app' && !perm) {
    return createDeniedService<PlatformServices['eventBus']>('eventBus', ctx.pluginId);
  }

  const scopePrefix = ctx.scope
    ? `v1.t.${encodeScopeSegment(ctx.scope.tenantId)}.p.${encodeScopeSegment(ctx.scope.projectId)}.`
    : '';

  const checkTopic = (topic: string, op: 'publish' | 'subscribe') => {
    if (typeof topic !== 'string' || topic.length === 0 || topic.includes('\0')) {
      throw new PermissionError(
        'EventBus topic must be a non-empty string without null bytes',
        { plugin: ctx.pluginId, permission: `platform.events.${op}` },
      );
    }
    if (isReservedEventNamespace(topic)) {
      throw new PermissionError(
        `EventBus topic '${topic}' uses a reserved prefix`,
        { plugin: ctx.pluginId, permission: `platform.events.${op}` },
      );
    }
    if (typeof perm === 'object' && perm !== null) {
      const allowed = op === 'publish' ? perm.publish : perm.subscribe;
      if (allowed !== undefined && !allowed.some((pattern) => matchesEventTopic(pattern, topic))) {
        throw new PermissionError(
          `EventBus topic '${topic}' not allowed for ${op}. Permitted: ${allowed.join(', ')}`,
          { plugin: ctx.pluginId, permission: `platform.events.${op}` },
        );
      }
    }
  };

  const maxPayloadBytes = ctx.eventBusLimits?.maxPayloadBytes ?? DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES;
  const publishesPerMin = ctx.eventBusLimits?.publishesPerMin ?? DEFAULT_EVENT_BUS_PUBLISHES_PER_MIN;

  return {
    publish: async (topic, event) => {
      checkTopic(topic, 'publish');
      const payloadBytes = measureCanonicalJsonBytes(event);
      if (ctx.quotaEngine && ctx.billing) {
        await ctx.quotaEngine.enforceMatchingPerCallLimits({
          billing: ctx.billing,
          resource: 'eventBus',
          metric: 'eventBus.max_payload_bytes',
          value: payloadBytes,
          explicitLimit: maxPayloadBytes,
          recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
        });
      } else {
        enforceByteLimit({
          resource: 'eventBus',
          metric: 'eventBus.max_payload_bytes',
          bytes: payloadBytes,
          limit: maxPayloadBytes,
          billing: ctx.billing,
        });
      }
      if (ctx.quotaEngine && ctx.billing) {
        await ctx.quotaEngine.enforceMatchingBurstLimits({
          billing: ctx.billing,
          resource: 'eventBus',
          metric: 'eventBus.publishes_per_min',
          cost: 1,
          explicitLimit: publishesPerMin,
        });
      }
      return adapter.publish(`${scopePrefix}${topic}`, event);
    },
    subscribe: (topic, handler) => {
      checkTopic(topic, 'subscribe');
      return adapter.subscribe(`${scopePrefix}${topic}`, handler);
    },
  };
};

const wrapLogs: AdapterMiddlewareFn<PlatformServices['logs']> = (adapter, ctx) => {
  const allowAll = ctx.permissions.platform?.logs === true;
  if (ctx.scope?.actorType === 'app' && !allowAll) {
    return createDeniedService<PlatformServices['logs']>('logs', ctx.pluginId);
  }
  if (ctx.scope?.mode === 'secured' && !ctx.scope.tenantId) {
    throw new PermissionError('Logs access requires tenantId in secured mode', {
      plugin: ctx.pluginId,
      permission: 'platform.logs',
    });
  }
  if (allowAll && !ctx.scope) {
    return adapter;
  }

  const scope = ctx.scope;

  const matchesRecord = (record: LogRecord): boolean => {
    const fields = record.fields ?? {};
    if (scope) {
      if (fields['tenantId'] !== scope.tenantId) {
        return false;
      }
      if (!allowAll && fields['projectId'] !== scope.projectId) {
        return false;
      }
    }
    if (allowAll) {
      return true;
    }
    const owner = fields['plugin'] ?? fields['pluginId'];
    return owner === ctx.pluginId;
  };

  const scopeFilters = (filters?: LogQuery): LogQuery => {
    const forced: Record<string, unknown> = {};
    if (scope) {
      forced['tenantId'] = scope.tenantId;
      if (!allowAll) {
        forced['projectId'] = scope.projectId;
      }
    }
    if (!allowAll) {
      forced['pluginId'] = ctx.pluginId;
      forced['plugin'] = ctx.pluginId;
    }
    return Object.assign({}, filters, forced) as LogQuery;
  };

  return {
    query: async (q, options) => {
      const result = await adapter.query(scopeFilters(q), options);
      const filtered = result.logs.filter(matchesRecord);
      if (filtered.length === result.logs.length) {
        return result;
      }
      return {
        ...result,
        logs: filtered,
        total: filtered.length,
        hasMore: false,
      };
    },
    getById: async (id) => {
      const record = await adapter.getById(id);
      if (!record || !matchesRecord(record)) {
        return null;
      }
      return record;
    },
    search: async (searchText, options) => {
      const result = await adapter.search(searchText, {
        ...options,
        filters: scopeFilters(options?.filters),
      });
      const filtered = result.logs.filter(matchesRecord);
      if (filtered.length === result.logs.length) {
        return result;
      }
      return {
        ...result,
        logs: filtered,
        total: filtered.length,
        hasMore: false,
      };
    },
    subscribe: (callback, filters) =>
      adapter.subscribe((record) => {
        if (matchesRecord(record)) {
          callback(record);
        }
      }, scopeFilters(filters)),
    getStats: () => adapter.getStats(),
    getCapabilities: () => adapter.getCapabilities(),
  };
};

type ScopedNotificationEvent = Parameters<INotifier['notify']>[0] & {
  _tenantId?: string;
  _projectId?: string;
};

const wrapNotifier: AdapterMiddlewareFn<INotifier> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.notifier;
  if (!perm) {return createDeniedService<INotifier>('notifier', ctx.pluginId);}

  const canEmit = perm.emit === true;
  const subPerm = perm.subscribe;
  const wildcardSources = subPerm?.sources.includes('*') ?? false;
  const allowedSources: string[] | undefined = wildcardSources ? undefined : subPerm?.sources;
  const allowedSeverity = subPerm?.severity;
  const scope = ctx.scope;

  return {
    notify: canEmit
      ? async (event) => {
          const stamped: ScopedNotificationEvent = scope
            ? { ...event, source: ctx.pluginId, _tenantId: scope.tenantId, _projectId: scope.projectId }
            : { ...event, source: ctx.pluginId };
          if (ctx.quotaEngine && ctx.billing) {
            await runWithNotifierQuota({
              engine: ctx.quotaEngine,
              billing: ctx.billing,
              execute: () => adapter.notify(stamped),
            });
            return;
          }
          await adapter.notify(stamped);
        }
      : () => Promise.reject(new PermissionError('Notifier emit access denied', { plugin: ctx.pluginId, permission: 'platform.notifier.emit' })),

    subscribe: subPerm
      ? (filter, handler) =>
          adapter.subscribe(filter, async (event) => {
            if (scope) {
              const scopedEvent = event as ScopedNotificationEvent;
              if (scopedEvent._tenantId !== scope.tenantId || scopedEvent._projectId !== scope.projectId) {
                return;
              }
            }
            if (allowedSources && !allowedSources.includes(event.source ?? '')) {return;}
            if (allowedSeverity && !allowedSeverity.includes(event.severity ?? 'info')) {return;}
            await handler(event);
          })
      : () => { throw new PermissionError('Notifier subscribe access denied', { plugin: ctx.pluginId, permission: 'platform.notifier.subscribe' }); },
  } satisfies INotifier;
};

// ─── Registry ────────────────────────────────────────────────────────────────

/**
 * Single source of truth for all platform adapters.
 *
 * Adding a new field to PluginServices causes a compile error here.
 * Platform-only fields (e.g. serviceTransport) live in PlatformServices only
 * and must NOT be in this registry — they are excluded from plugin context.
 * until a corresponding entry is added. Each entry declares (in pipeline order):
 *   - analyticsFactory:      optional product-usage tracking (LLM and embeddings)
 *   - routerFactory:         optional platform-level routing (LLMRouter, etc.)
 *   - resourceBrokerFactory: optional rate limiting / queuing
 *   - postAssemblyFactory:   optional outermost wrap (e.g. PII redaction)
 *   - governance:            plugin-level permission enforcement
 *   - ipc:                   how the adapter crosses the process boundary
 *
 * Pipeline per adapter (left → right, applied by assemblePlatform):
 *   raw → [analyticsFactory] → [routerFactory] → [resourceBrokerFactory] → [postAssemblyFactory] → [governance] → plugin
 */
export const ADAPTER_REGISTRY = {
  activity: {
    governance: {
      strategy: 'wrap',
      fn: (adapter: NonNullable<PlatformServices['activity']>, ctx) =>
        ctx.permissions.platform?.activity ? adapter : createDeniedService('activity', ctx.pluginId),
    },
    ipc: { strategy: 'absent' },
  },
  logger: {
    governance: { strategy: 'wrap', fn: wrapLogger },
    ipc: { strategy: 'local' },
  },

  llm: {
    analyticsFactory: (raw: ILLM, analytics: IAnalytics, config: unknown) =>
      new AnalyticsLLM(raw, analytics, (config as { _pricing?: UsagePricingConfig } | undefined)?._pricing),
    routerFactory: (raw: ILLM, config: unknown) => {
      // Do NOT wrap dynamically loaded tier adapters in createQueuedLLM:
      // QueuedLLM dispatches by registered resource name ('llm'), which is bound
      // to the default adapter and would misroute or fail with 'Resource not registered'.
      // LLMRouter.ensureBeforeUpstreamAttemptIfUnqueued + wrapLlmWithQuota already
      // enforce pre-I/O dispatch fencing on unqueued tier adapters (Round 3 P0-1).
      const c = config as LLMRouterConfig & { logger?: ILogger };
      return new LLMRouter(raw, c, c.logger);
    },
    resourceBrokerFactory: (raw: ILLM, broker: unknown) =>
      createQueuedLLM(broker as IResourceBroker, raw),
    postAssemblyFactory: (raw: ILLM, config: unknown) => {
      const privacyCfg = (config as { _privacy?: PIIRedactionConfig })._privacy;
      if (!privacyCfg || privacyCfg.enabled === false) { return raw; }
      return createPIIRedactionLLM(raw, privacyCfg);
    },
    governance: { strategy: 'wrap', fn: wrapLlm },
    ipc: { strategy: 'proxy', create: (t) => new LLMProxy(t) },
  },

  embeddings: {
    analyticsFactory: (raw: IEmbeddings, analytics: IAnalytics, config: unknown) =>
      new AnalyticsEmbeddings(raw, analytics, (config as { _pricing?: UsagePricingConfig } | undefined)?._pricing),
    resourceBrokerFactory: (raw: IEmbeddings, broker: unknown) =>
      createQueuedEmbeddings(broker as IResourceBroker, raw),
    governance: { strategy: 'wrap', fn: wrapEmbeddings },
    ipc: { strategy: 'proxy', create: (t) => new EmbeddingsProxy(t) },
  },

  vectorStore: {
    resourceBrokerFactory: (raw: IVectorStore, broker: unknown) =>
      createQueuedVectorStore(broker as IResourceBroker, raw),
    governance: { strategy: 'wrap', fn: wrapVectorStore },
    ipc: { strategy: 'proxy', create: (t) => new VectorStoreProxy(t) },
  },

  cache: {
    governance: { strategy: 'wrap', fn: wrapCache },
    ipc: { strategy: 'proxy', create: (t) => new CacheProxy(t) },
  },

  storage: {
    governance: { strategy: 'wrap', fn: wrapStorage },
    ipc: { strategy: 'proxy', create: (t) => new StorageProxy(t) },
  },

  analytics: {
    governance: {
      strategy: 'wrap',
      fn: (adapter: PlatformServices['analytics'], ctx) => {
        if (ctx.scope?.actorType === 'app' && !ctx.permissions.platform?.analytics) {
          return createDeniedService<PlatformServices['analytics']>('analytics', ctx.pluginId);
        }
        const grant = ctx.permissions.platform?.analyticsRead;
        const types = grant?.types;
        const scoped = isBoundPluginAnalytics(adapter) ? adapter as IPluginAnalytics : undefined;
        const scope = ctx.scope;
        return {
          track: (event: string, properties?: Record<string, unknown>) => {
            const stamped = scope
              ? {
                  ...(properties ?? {}),
                  _tenantId: scope.tenantId,
                  _projectId: scope.projectId,
                  _principalId: scope.principalId,
                }
              : properties;
            return adapter.track(event, stamped);
          },
          identify: (userId: string, traits?: Record<string, unknown>) => adapter.identify(userId, traits),
          flush: () => adapter.flush(),
          getEvents: (query: Parameters<NonNullable<IPluginAnalytics['getEvents']>>[0]) => {
            if (!grant?.projectEvents || !scoped?.getEvents) {
              throw new PermissionError('Analytics getEvents access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectEvents',
              });
            }
            return scoped.getEvents(query);
          },
          getStats: () => {
            if (!grant?.projectStats || !scoped?.getStats) {
              throw new PermissionError('Analytics getStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectStats',
              });
            }
            return scoped.getStats();
          },
          getEventTypeStats: (query: { from: string; to: string }) => {
            if (!grant?.projectStats || !scoped?.getEventTypeStats) {
              throw new PermissionError('Analytics getEventTypeStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectStats',
              });
            }
            return scoped.getEventTypeStats(query);
          },
          getDailyStats: (query: NonNullable<Parameters<NonNullable<typeof adapter.getDailyStats>>[0]>) => {
            if (!Array.isArray(types) || types.length === 0 || !adapter.getDailyStats) {
              throw new PermissionError('Analytics getDailyStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.types',
              });
            }
            return adapter.getDailyStats(validateAnalyticsReadQuery(query, types));
          },
        };
      },
    },
    ipc: {
      strategy: 'noop',
      create: () => ({
        track: async () => {},
        identify: async () => {},
        flush: async () => {},
      }),
    },
  },

  eventBus: {
    governance: { strategy: 'wrap', fn: wrapEventBus },
    ipc: { strategy: 'proxy', create: (t) => new EventBusProxy(t) },
  },

  config: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'proxy', create: (t) => new ConfigProxy(t) },
  },

  invoke: {
    governance: { strategy: 'pass-through' },
    ipc: {
      strategy: 'noop',
      create: () => ({
        call: async () => ({ success: false as const, error: 'Invoke not available in proxy context' }),
        isAvailable: async () => false,
      }),
    },
  },

  documentDatabase: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) =>
        wrapDocumentDatabase(adapter, ctx.pluginId, ctx.permissions, ctx.scope, {
          ...(ctx.billing ? { billing: ctx.billing } : {}),
          ...(ctx.quotaEngine ? { quotaEngine: ctx.quotaEngine } : {}),
          ...(ctx.documentDatabaseLimits ?? {}),
        }),
    },
    ipc: { strategy: 'proxy', create: (t) => new DocumentDatabaseProxy(t) },
  },

  kvStore: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) =>
        wrapKVStore(adapter, ctx.pluginId, ctx.permissions, ctx.scope, {
          ...(ctx.billing ? { billing: ctx.billing } : {}),
          ...(ctx.quotaEngine ? { quotaEngine: ctx.quotaEngine } : {}),
          ...(ctx.kvStoreLimits ?? {}),
        }),
    },
    ipc: { strategy: 'proxy', create: (t) => new KVStoreProxy(t) },
  },

  logs: {
    governance: { strategy: 'wrap', fn: wrapLogs },
    ipc: {
      strategy: 'noop',
      create: () => ({
        query: async () => ({ logs: [] as never[], total: 0, hasMore: false, source: 'buffer' as const }),
        getById: async () => null,
        search: async () => ({ logs: [] as never[], total: 0, hasMore: false }),
        subscribe: () => () => {},
        getStats: async () => ({}),
        getCapabilities: () => ({
          hasBuffer: false,
          hasPersistence: false,
          hasSearch: false,
          hasStreaming: false,
        }),
      }),
    },
  },

  // Governed outbound MCP client (ADR-0068 / S-428)
  mcp: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) => {
        const resolved = adapter ?? getMcpClientFactory()?.({
          tenantId: ctx.scope?.tenantId,
          projectId: ctx.scope?.projectId,
          userId: ctx.scope?.userId,
          pluginId: ctx.pluginId,
          securedMode: ctx.scope?.mode === 'secured',
          allowPersonalServers: ctx.allowPersonalMcp === true,
          ...(ctx.isAutomation !== undefined ? { isAutomation: ctx.isAutomation } : {}),
          ...(ctx.mcpAutomationContext ? { automationContext: ctx.mcpAutomationContext } : {}),
          authHeaders: ctx.mcpAuthHeaders,
        });
        return wrapMcpClient(resolved, ctx.permissions, ctx.pluginId);
      },
    },
    ipc: { strategy: 'proxy', create: (t) => new McpProxy(t) },
  },

  // Governed outbound notifier — proxied over IPC when permissions.platform.notifier is granted
  notifier: {
    governance: { strategy: 'wrap', fn: wrapNotifier },
    ipc: { strategy: 'proxy', create: (t) => new NotifierProxy(t) },
  },

  artifacts: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'absent' },
  },

  snapshotManager: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'absent' },
  },
 
} satisfies { [K in keyof Required<PluginServices>]: AdapterDescriptor<any> };

export type AdapterRegistryKey = keyof typeof ADAPTER_REGISTRY;

// Plain data derivative of ADAPTER_REGISTRY's key set — the registry itself
// holds governance/factory functions and isn't safe to serialize or expose
// on a public API surface. This is: consumers (e.g. the kb-create installer)
// that need to validate a capability/role name against the canonical list
// without pulling in the runtime's internals.
export const ADAPTER_REGISTRY_KEYS: AdapterRegistryKey[] =
  Object.keys(ADAPTER_REGISTRY) as AdapterRegistryKey[];

// Re-export for consumers that only need the governance helpers
export {
  wrapLogger,
  wrapLlm,
  wrapEmbeddings,
  wrapVectorStore,
  wrapCache,
  wrapStorage,
  wrapEventBus,
  wrapLogs,
  wrapNotifier,
  wrapMcpClient,
  createDeniedService,
};

// Re-export permission spec type for use by wrap functions
export type { PermissionSpec };
