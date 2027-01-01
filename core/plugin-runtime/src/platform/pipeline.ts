/**
 * Platform adapter pipeline.
 *
 * Two phases:
 *   1. assemblePlatform()       — system-level: broker → analytics → router → PII (once at startup)
 *   2. applyPluginGovernance()  — per-plugin: adapter middlewares → governance (per context)
 */

import {
  QuotaGovernanceEngine,
  type BillingContext,
  type IQuotasClient,
  type UsagePricingConfig,
} from '@kb-labs/core-platform';
import type { PlatformServices, PluginServices, PermissionSpec } from '@kb-labs/plugin-contracts';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import { ADAPTER_REGISTRY } from './adapter-registry.js';
import type { AdapterLifecycle, AdapterMiddlewareFn } from './middleware.js';
import type { ExecutionScope } from './execution-scope.js';
import {
  registerEngineDocs,
  type QuotaExecutionHandle,
  type QuotaLLMOptions,
} from './quota-binding.js';
import type { AdapterMiddlewareDecl } from './pipeline-slots.js';
import { SLOT_ORDER } from './pipeline-slots.js';

// ─── Diagnostic logger interface ─────────────────────────────────────────────

/** Minimal logger shape required for diagnostic emission. Structurally compatible with ILogger. */
interface DiagLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
}

// ─── Platform config ─────────────────────────────────────────────────────────

/**
 * Per-adapter router configuration, keyed by adapter name.
 * Passed to `routerFactory` when building the platform-level pipeline.
 */
export type PlatformConfig = Partial<Record<keyof PlatformServices, unknown>>;

// ─── Loaded middleware ────────────────────────────────────────────────────────

/**
 * A resolved adapter middleware, ready to be applied in the pipeline.
 * Loader resolves the handler module and populates this from AdapterMiddlewareDecl.
 */
export interface LoadedMiddleware {
  /** Source declaration (from AdapterManifest). */
  readonly decl: AdapterMiddlewareDecl;
  /** Resolved wrap function. */
   
  readonly fn: AdapterMiddlewareFn<any>;
}

// ─── Shared platform QuotaGovernanceEngine registry ──────────────────────────

const platformQuotaEngines = new WeakMap<object, QuotaGovernanceEngine>();

/**
 * Authoritative quota metadata attached to an assembled `PlatformServices` instance.
 */
export interface PlatformQuotaMetadata {
  readonly installationId?: string;
  readonly usagePricing?: UsagePricingConfig;
  readonly usesQueuedLlm?: boolean;
  readonly llmModel?: string;
  readonly embeddingsModel?: string;
}

const platformQuotaMetadata = new WeakMap<object, PlatformQuotaMetadata>();

/**
 * Attach authoritative quota metadata to an assembled `PlatformServices` instance.
 */
export function setPlatformQuotaMetadata(
  platform: object,
  meta: PlatformQuotaMetadata,
): void {
  platformQuotaMetadata.set(platform, meta);
}

/**
 * Retrieve authoritative quota metadata attached to a `PlatformServices`
 * instance (walks the prototype chain to handle `Object.create(platform)` scopes).
 */
export function getPlatformQuotaMetadata(
  platform: object | undefined,
): PlatformQuotaMetadata | undefined {
  let current: object | null | undefined = platform;
  while (current && current !== Object.prototype) {
    const meta = platformQuotaMetadata.get(current);
    if (meta) {
      return meta;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

interface TtlBytesFreedEvent {
  readonly store: 'document' | 'kv';
  readonly collection?: string;
  readonly bytesFreed: number;
  readonly objectKey?: string;
  readonly installationId?: string;
  readonly tenantId?: string;
  readonly projectId?: string;
}

interface BytesFreedSetterTarget {
  setOnBytesFreed?: (handler: (event: TtlBytesFreedEvent) => void) => void;
}

/**
 * Attach a shared `QuotaGovernanceEngine` to an assembled `PlatformServices` instance.
 */
export function setPlatformQuotaEngine(
  platform: object,
  engine: QuotaGovernanceEngine,
  docs?: object,
): void {
  platformQuotaEngines.set(platform, engine);
  if (docs) {
    registerEngineDocs(engine, docs);
  }
}

/**
 * Retrieve the shared `QuotaGovernanceEngine` attached to a `PlatformServices`
 * instance (walks the prototype chain to handle `Object.create(platform)` scopes).
 */
export function getPlatformQuotaEngine(
  platform: object | undefined,
): QuotaGovernanceEngine | undefined {
  let current: object | null | undefined = platform;
  while (current && current !== Object.prototype) {
    const engine = platformQuotaEngines.get(current);
    if (engine) {
      return engine;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

// ─── No-op lifecycle (used when no lifecycle hooks are needed) ────────────────

const NOOP_LIFECYCLE: AdapterLifecycle = {
  onReady: () => {},
  onDispose: () => {},
  on: () => {},
};

// ─── Phase 1: system-level assembly ──────────────────────────────────────────

/**
 * Build the platform-level pipeline for all adapters (once at startup).
 *
 * Applies four factory stages from ADAPTER_REGISTRY in order, for each adapter:
 *   1. resourceBrokerFactory — innermost: rate limiting / queuing (e.g. QueuedLLM)
 *   2. analyticsFactory      — records product usage for LLM and embeddings
 *   3. routerFactory         — outermost routing layer (e.g. LLMRouter with tier dispatch)
 *   4. postAssemblyFactory   — outermost wrap (e.g. PII redaction)
 *
 * Stage order rationale: QueuedLLM.complete() routes through broker.enqueue() → executor,
 * NOT through this.realLLM. The executor is registered before assembly with the raw adapter.
 * If analytics/router wrap the raw adapter BEFORE QueuedLLM wraps it, those wrappers
 * are bypassed for complete() calls (executor captures raw). By making broker innermost,
 * analytics and router correctly intercept every call before it reaches the queue.
 *
 * Analytics instance is taken from `raw.analytics` — set it in the container
 * before calling this function.
 *
 * The result is a fully assembled PlatformServices that can be passed to
 * `applyPluginGovernance()` for each plugin.
 *
 * @param raw     - Raw platform services (analytics must already be set)
 * @param config  - Per-adapter config keyed by adapter name
 * @param broker  - ResourceBroker instance for rate limiting / queuing
 */
export function assemblePlatform(
  raw: PlatformServices,
  config: PlatformConfig,
  broker: IResourceBroker,
  diagLogger?: DiagLogger,
): PlatformServices {
  const result = Object.fromEntries(
    (Object.keys(ADAPTER_REGISTRY) as Array<keyof PlatformServices>).map(key => [key, raw[key]])
  ) as unknown as PlatformServices;
  const analytics = raw.analytics;

  const trace: Array<{ adapter: string; stage: string; applied: boolean }> = [];

  for (const key of Object.keys(ADAPTER_REGISTRY) as Array<keyof PlatformServices>) {
    const def = ADAPTER_REGISTRY[key as keyof typeof ADAPTER_REGISTRY];
    let adapter = result[key] as unknown;
    if (adapter === undefined) { continue; }

    const adapterKey = String(key);
    type F1 = (r: unknown, a: unknown) => unknown;

    // Resolve each factory under narrowing, or undefined when the stage does not apply.
    const rbf = 'resourceBrokerFactory' in def
      ? (def.resourceBrokerFactory as F1) : undefined;
    const af = ('analyticsFactory' in def && !!analytics)
      ? (def.analyticsFactory as (r: unknown, a: unknown, c: unknown) => unknown) : undefined;
    const rf = ('routerFactory' in def && config[key] !== undefined)
      ? (def.routerFactory as F1) : undefined;
    const paf = ('postAssemblyFactory' in def && config[key] !== undefined)
      ? (def.postAssemblyFactory as F1) : undefined;

    // Applies one factory stage and records to trace when diagLogger is set.
    const applyStage = (stage: string, fn: F1 | undefined, arg: unknown): void => {
      if (fn !== undefined) { adapter = fn(adapter, arg); }
      if (diagLogger) { trace.push({ adapter: adapterKey, stage, applied: fn !== undefined }); }
    };

    // Stage 1: resource broker (innermost — executor captures raw adapter at registration time)
    applyStage('resourceBrokerFactory', rbf, broker);
    // Stage 2: analytics (wraps queue so tracking fires for every complete() call)
    if (af) { adapter = af(adapter, analytics, config[key]); }
    if (diagLogger) { trace.push({ adapter: adapterKey, stage: 'analyticsFactory', applied: af !== undefined }); }
    // Stage 3: router (e.g. LLMRouter injects tier/provider metadata seen by analytics)
    const stageConfig =
      key === 'llm' && config[key] && typeof config[key] === 'object'
        ? { ...(config[key] as Record<string, unknown>), _broker: broker, _analytics: analytics }
        : config[key];
    applyStage('routerFactory', rf, stageConfig);
    // Stage 4: outermost wrap (e.g. PII redaction)
    applyStage('postAssemblyFactory', paf, config[key]);

    (result as unknown as Record<string, unknown>)[key] = adapter;
  }

  const llmCfg = config.llm as { _pricing?: UsagePricingConfig; pricing?: UsagePricingConfig; model?: string } | undefined;
  const embCfg = config.embeddings as { _pricing?: UsagePricingConfig; pricing?: UsagePricingConfig; model?: string } | undefined;
  const rootCfg = config as {
    _pricing?: UsagePricingConfig;
    usagePricing?: UsagePricingConfig;
    installationId?: string;
    _installationId?: string;
  };
  const usagePricing =
    llmCfg?._pricing ??
    llmCfg?.pricing ??
    embCfg?._pricing ??
    embCfg?.pricing ??
    rootCfg.usagePricing ??
    rootCfg._pricing;
  const installationId =
    rootCfg.installationId?.trim() ||
    rootCfg._installationId?.trim() ||
    process.env.KB_INSTALLATION_ID?.trim() ||
    undefined;
  const llmModel =
    (typeof llmCfg?.model === 'string' && llmCfg.model.trim() ? llmCfg.model.trim() : undefined) ??
    (raw.llm &&
    'model' in raw.llm &&
    typeof (raw.llm as { model?: unknown }).model === 'string'
      ? ((raw.llm as { model?: string }).model?.trim() || undefined)
      : undefined);
  const embeddingsModel =
    (typeof embCfg?.model === 'string' && embCfg.model.trim() ? embCfg.model.trim() : undefined) ??
    (raw.embeddings &&
    'model' in raw.embeddings &&
    typeof (raw.embeddings as { model?: unknown }).model === 'string'
      ? ((raw.embeddings as { model?: string }).model?.trim() || undefined)
      : undefined);
  const usesQueuedLlm = Boolean(raw.llm && 'resourceBrokerFactory' in ADAPTER_REGISTRY.llm);
  setPlatformQuotaMetadata(result, {
    ...(installationId !== undefined ? { installationId } : {}),
    ...(usagePricing !== undefined ? { usagePricing } : {}),
    ...(llmModel !== undefined ? { llmModel } : {}),
    ...(embeddingsModel !== undefined ? { embeddingsModel } : {}),
    usesQueuedLlm,
  });

  const rawDocs = raw.documentDatabase;
  if (
    rawDocs &&
    typeof rawDocs.transaction === 'function' &&
    !rawDocs.constructor?.name?.includes('NoOp')
  ) {
    const rawKv =
      raw.kvStore && !raw.kvStore.constructor?.name?.includes('NoOp')
        ? raw.kvStore
        : undefined;
    const engine = new QuotaGovernanceEngine({
      docs: rawDocs,
      ...(rawKv ? { kv: rawKv } : {}),
      ...(raw.logger ? { logger: raw.logger } : {}),
    });
    if (usagePricing) {
      void engine
        .getPricingCatalog(installationId || process.env.KB_INSTALLATION_ID?.trim() || 'default')
        .seedFromConfig(usagePricing)
        .catch(() => {});
    }
    setPlatformQuotaEngine(result, engine, rawDocs);

    const wireBytesFreedHook = (target: object | undefined): void => {
      const hookTarget = target as BytesFreedSetterTarget | undefined;
      if (typeof hookTarget?.setOnBytesFreed !== 'function') {
        return;
      }
      hookTarget.setOnBytesFreed((event) => {
        if (event.objectKey && event.installationId && event.tenantId && event.projectId) {
          const metric = event.store === 'kv' ? 'kvStore.stored_bytes' : 'documentDatabase.stored_bytes';
          const resource = event.store === 'kv' ? 'kvStore' : 'documentDatabase';
          void engine.creditGaugeObjectDelete({
            installationId: event.installationId,
            tenantId: event.tenantId,
            projectId: event.projectId,
            resource,
            metric,
            objectKey: event.objectKey,
            reason: 'sqlite_ttl_sweep',
          }).catch((err: unknown) => {
            raw.logger?.warn?.('Failed to credit TTL-swept gauge object', {
              store: event.store,
              objectKey: event.objectKey,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        } else if (event.bytesFreed > 0) {
          raw.logger?.debug?.('SQLite TTL sweep reclaimed bytes', {
            store: event.store,
            ...(event.collection ? { collection: event.collection } : {}),
            bytesFreed: event.bytesFreed,
          });
        }
      });
    };
    wireBytesFreedHook(rawDocs);
    wireBytesFreedHook(rawKv);
  }

  if (process.env.KB_DEBUG === 'true' && diagLogger !== undefined) {
    diagLogger.debug('kb.diag.pipeline', {
      event: 'kb.diag.pipeline',
      v: 1,
      data: trace,
      ts: Date.now(),
    });
  }

  return result;
}

// ─── Phase 2: per-plugin governance ──────────────────────────────────────────

/**
 * Apply plugin-level governance to an already-assembled platform.
 *
 * Builds a middleware chain per adapter:
 *   1. System governance from ADAPTER_REGISTRY (always last — 'governance' slot)
 *   2. Adapter-provided middlewares sorted by slot order, then local priority
 *
 * @param platform         - Assembled platform (output of assemblePlatform)
 * @param permissions      - Plugin's declared permissions
 * @param pluginId         - Plugin ID (used in logger child + notifier source override)
 * @param adapterMiddlewares - Resolved middlewares from loaded adapter manifests
 * @param lifecycle        - Lifecycle hooks (onReady/onDispose/on) for this plugin instance
 */
export interface ApplyPluginGovernanceMcpOptions {
  readonly allowPersonalMcp?: boolean;
  readonly isAutomation?: boolean;
  readonly automationContext?: import('./mcp-governance.js').McpAutomationContext;
  readonly mcpAuthHeaders?: Readonly<Record<string, string>>;
}

export interface ApplyPluginGovernanceQuotaOptions {
  readonly billing?: BillingContext;
  readonly quotaEngine?: QuotaGovernanceEngine;
  readonly quotas?: IQuotasClient;
  readonly quotaExecutionHandle?: QuotaExecutionHandle;
  readonly eventBusLimits?: {
    readonly maxPayloadBytes?: bigint;
    readonly publishesPerMin?: number;
  };
  readonly cacheLimits?: {
    readonly maxValueBytes?: bigint;
  };
  readonly embeddingsLimits?: {
    readonly maxBatchItems?: number;
    readonly rpm?: number;
    readonly costFemtoPerToken?: bigint;
  };
  readonly vectorStoreLimits?: {
    readonly maxUpsertBatch?: number;
    readonly writeOpsPerMin?: number;
  };
  readonly storageLimits?: {
    readonly maxObjectBytes?: bigint;
  };
  readonly documentDatabaseLimits?: {
    readonly maxDocBytes?: bigint;
    readonly writeOpsPerMin?: number;
  };
  readonly kvStoreLimits?: {
    readonly maxValueBytes?: bigint;
    readonly writeOpsPerMin?: number;
  };
  readonly llmQuotaOptions?: Omit<QuotaLLMOptions, 'engine' | 'billing' | 'permissions' | 'pluginId'>;
  readonly usagePricing?: UsagePricingConfig;
}

export function applyPluginGovernance(
  platform: PlatformServices,
  permissions: PermissionSpec,
  pluginId: string,
  adapterMiddlewares: LoadedMiddleware[] = [],
  lifecycle: AdapterLifecycle = NOOP_LIFECYCLE,
  diagLogger?: DiagLogger,
  scope?: ExecutionScope,
  alreadyGoverned = false,
  mcpOptions?: ApplyPluginGovernanceMcpOptions,
  quotaOptions?: ApplyPluginGovernanceQuotaOptions,
): PluginServices {
  const resolvedQuotaEngine =
    quotaOptions?.quotaEngine ?? getPlatformQuotaEngine(platform);
  const platformMeta = getPlatformQuotaMetadata(platform);
  const resolvedUsagePricing = quotaOptions?.usagePricing ?? platformMeta?.usagePricing;
  const mergedLlmQuotaOptions =
    resolvedUsagePricing || platformMeta?.usesQueuedLlm || platformMeta?.llmModel || quotaOptions?.llmQuotaOptions
      ? {
          ...(platformMeta?.llmModel ? { pinnedModel: platformMeta.llmModel } : {}),
          ...(resolvedUsagePricing ? { analyticsPricing: resolvedUsagePricing } : {}),
          ...(platformMeta?.usesQueuedLlm ? { usesQueuedLlm: true } : {}),
          ...(quotaOptions?.llmQuotaOptions ?? {}),
        }
      : undefined;
  const resolvedEmbeddingsLimits =
    quotaOptions?.embeddingsLimits || platformMeta?.embeddingsModel
      ? {
          ...(platformMeta?.embeddingsModel ? { model: platformMeta.embeddingsModel } : {}),
          ...(quotaOptions?.embeddingsLimits ?? {}),
        }
      : undefined;
  const ctx = {
    permissions,
    pluginId,
    lifecycle,
    ...(scope ? { scope } : {}),
    ...(quotaOptions?.billing ? { billing: quotaOptions.billing } : {}),
    ...(resolvedQuotaEngine ? { quotaEngine: resolvedQuotaEngine } : {}),
    ...(quotaOptions?.quotas ? { quotas: quotaOptions.quotas } : {}),
    ...(quotaOptions?.quotaExecutionHandle ? { quotaExecutionHandle: quotaOptions.quotaExecutionHandle } : {}),
    ...(quotaOptions?.eventBusLimits ? { eventBusLimits: quotaOptions.eventBusLimits } : {}),
    ...(quotaOptions?.cacheLimits ? { cacheLimits: quotaOptions.cacheLimits } : {}),
    ...(resolvedEmbeddingsLimits ? { embeddingsLimits: resolvedEmbeddingsLimits } : {}),
    ...(quotaOptions?.vectorStoreLimits ? { vectorStoreLimits: quotaOptions.vectorStoreLimits } : {}),
    ...(quotaOptions?.storageLimits ? { storageLimits: quotaOptions.storageLimits } : {}),
    ...(quotaOptions?.documentDatabaseLimits ? { documentDatabaseLimits: quotaOptions.documentDatabaseLimits } : {}),
    ...(quotaOptions?.kvStoreLimits ? { kvStoreLimits: quotaOptions.kvStoreLimits } : {}),
    ...(mergedLlmQuotaOptions ? { llmQuotaOptions: mergedLlmQuotaOptions } : {}),
    ...(resolvedUsagePricing ? { usagePricing: resolvedUsagePricing } : {}),
    ...(mcpOptions?.allowPersonalMcp !== undefined ? { allowPersonalMcp: mcpOptions.allowPersonalMcp } : {}),
    ...(mcpOptions?.isAutomation !== undefined ? { isAutomation: mcpOptions.isAutomation } : {}),
    ...(mcpOptions?.automationContext ? { mcpAutomationContext: mcpOptions.automationContext } : {}),
    ...(mcpOptions?.mcpAuthHeaders ? { mcpAuthHeaders: mcpOptions.mcpAuthHeaders } : {}),
  };
  // Only keys in ADAPTER_REGISTRY are included — platform-only fields (not in the registry)
  // are automatically excluded, enforcing the PlatformServices → PluginServices boundary.
  const result = Object.fromEntries(
    (Object.keys(ADAPTER_REGISTRY) as Array<keyof PluginServices>).map(key => [key, platform[key as keyof PlatformServices]])
  ) as unknown as PluginServices;

  for (const key of Object.keys(ADAPTER_REGISTRY) as Array<keyof PluginServices>) {
    const def = ADAPTER_REGISTRY[key as keyof typeof ADAPTER_REGISTRY];
    let adapter = result[key] as unknown;
    // Allow factory-backed MCP resolution even when `platform.mcp` starts undefined (P1 #6a).
    if (adapter === undefined && !(key === 'mcp' && Boolean(permissions.platform?.mcp))) {
      continue;
    }

    // Collect adapter-provided middlewares that target this adapter key
    const adapterMws = adapterMiddlewares
      .filter((mw) => mw.decl.target === key)
      .sort((a, b) => {
        const slotA = SLOT_ORDER.indexOf((a.decl.slot ?? 'post-resource-broker') as typeof SLOT_ORDER[number]);
        const slotB = SLOT_ORDER.indexOf((b.decl.slot ?? 'post-resource-broker') as typeof SLOT_ORDER[number]);
        if (slotA !== slotB) {return slotA - slotB;}
        return (a.decl.priority ?? 0) - (b.decl.priority ?? 0);
      });

    // Apply adapter-provided middlewares first (pre-governance)
    for (const mw of adapterMws) {
      adapter = mw.fn(adapter, ctx);
    }

    // Apply system governance last (always in 'governance' slot).
    // When the host already applied governance over IPC (`alreadyGoverned`), skip
    // re-wrapping `documentDatabase` / `kvStore` so collection and key names are
    // not double-prefixed before reaching the host's ACL check.
    const skipHostGovernedDb =
      alreadyGoverned && (key === 'documentDatabase' || key === 'kvStore');
    if (def.governance.strategy === 'wrap' && !skipHostGovernedDb) {
      adapter = (def.governance.fn as AdapterMiddlewareFn<unknown>)(adapter, ctx);
    }
    // 'pass-through' → adapter unchanged

    (result as unknown as Record<string, unknown>)[key] = adapter;

    if (process.env.KB_DEBUG === 'true' && diagLogger !== undefined) {
      diagLogger.debug('kb.diag.governance', {
        event: 'kb.diag.governance',
        v: 1,
        data: {
          adapter: key,
          pluginId,
          middlewaresApplied: adapterMws.map(mw => ({
            name: mw.decl.id,
            slot: mw.decl.slot ?? 'post-resource-broker',
            priority: mw.decl.priority ?? 0,
          })),
          governanceStrategy: def.governance.strategy,
        },
        ts: Date.now(),
      });
    }
  }

  return result;
}
