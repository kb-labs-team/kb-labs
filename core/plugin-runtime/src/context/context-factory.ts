import { bindPluginAnalytics } from '@kb-labs/core-platform';
/**
 * Plugin Context Factory
 *
 * Creates the full PluginContextV3 from a descriptor and platform services.
 */

import type {
  PluginContextV3,
  PluginContextDescriptor,
  PluginCallerContext,
  PluginCallerDescriptor,
  HostContext,
  PlatformServices,
  PluginServices,
  UIFacade,
  CleanupFn,
  ProcessIdentity,
} from "@kb-labs/plugin-contracts";
import {
  WILDCARD_PERMISSION,
  getLoggerMetadataFromHost,
  permissionSetAllows,
  resolvePluginPermissionId,
} from "@kb-labs/plugin-contracts";
import type {
  BillingContext,
  IQuotasClient,
  QuotaGovernanceEngine,
  UsagePricingConfig,
} from '@kb-labs/core-platform';
import { bindPluginActivity, createContextLogger, createErrorEnvelope } from "@kb-labs/core-platform";

import { createId } from "../utils/index.js";
import { createTraceContext } from "./trace.js";
import { createRuntimeAPI } from "../runtime/index.js";
import {
  createPluginAPI,
  type EventEmitterFn,
  type PluginInvokerFn,
  type CreatePluginAPIOptions,
} from "../api/index.js";
import {
  applyPluginGovernance,
  getPlatformQuotaEngine,
  getPlatformQuotaMetadata,
} from "../platform/pipeline.js";
import {
  extractSafeCallerAuthHeaders,
  isAutomationMcpCaller,
  isEligibleForPersonalMcp,
} from "../platform/mcp-governance.js";
import type { LoadedMiddleware } from "../platform/pipeline.js";
import { normalizeExecutionScope } from "../platform/execution-scope.js";
import { resolveBillingContext } from "../platform/billing-context.js";
import {
  createHostQuotasClient,
  createQuotaExecutionHandle,
  type QuotaExecutionHandle,
  type QuotaLLMOptions,
} from "../platform/quota-binding.js";
import { createStreamingLogger } from "./streaming-logger.js";
import { createStreamingUI } from "./streaming-ui.js";
import {
  createExecutionScopedConfig,
  getExecutionConfigResolver,
  resolveEligibleConfigUserId,
} from "./execution-config.js";

export interface CreateContextOptions {
  /**
   * Plugin context descriptor (from IPC)
   */
  descriptor: PluginContextDescriptor;

  /**
   * Platform services
   */
  platform: PlatformServices;

  /**
   * UI facade for output
   */
  ui: UIFacade;

  /**
   * Abort signal for cancellation
   */
  signal?: AbortSignal;

  /**
   * Event emitter function (optional)
   */
  eventEmitter?: EventEmitterFn;

  /**
   * Plugin invoker function (optional)
   */
  pluginInvoker?: PluginInvokerFn;

  /**
   * Current working directory (from WorkspaceLease)
   */
  cwd: string;

  /**
   * Output directory for artifacts (optional)
   */
  outdir?: string;

  /** Environment values explicitly supplied for this execution. */
  environment?: Record<string, string | undefined>;

  /** Enforce only the manifest's filesystem patterns, with no local defaults. */
  strictFilesystemPermissions?: boolean;

  /** True when the host already applied ExecutionScope prefixing over IPC. */
  alreadyGoverned?: boolean;

  /** Host-only platform root for execution-scoped config resolution (ADR-0065). */
  platformRoot?: string;

  /** Pre-resolved immutable config snapshot for this execution (ADR-0065). */
  resolvedConfigSnapshot?: unknown;

  /** True when `resolvedConfigSnapshot` was explicitly supplied (even if `undefined`). */
  hasResolvedConfigSnapshot?: boolean;

  /**
   * Resolved adapter middlewares from loaded adapter manifests.
   * Applied in slot/priority order before system governance.
   */
  adapterMiddlewares?: LoadedMiddleware[];

  /** Authoritative installation ID override for BillingContext resolution. */
  installationId?: string;

  /** Trusted billing context override (ADR-0075 §5). */
  billing?: BillingContext;

  /** Authoritative quota governance engine (when present on host). */
  quotaEngine?: QuotaGovernanceEngine;

  /** Pre-built read-only quotas client (e.g. `QuotasHostProxy` over IPC). */
  quotas?: IQuotasClient;

  /** Per-execution quota handle for `fs.run_write_bytes`. */
  quotaExecutionHandle?: QuotaExecutionHandle;

  /** Optional usage pricing override for LLM/embeddings quota resolution. */
  usagePricing?: UsagePricingConfig;

  /** Optional LLM quota options override. */
  llmQuotaOptions?: Omit<QuotaLLMOptions, 'engine' | 'billing' | 'permissions' | 'pluginId'>;

  /** Optional filesystem quota bounds. */
  fsLimits?: {
    maxSingleWriteBytes?: bigint;
    runWriteBytes?: bigint;
  };
}

export interface CreateContextResult<TConfig = unknown> {
  /**
   * The created context
   */
  context: PluginContextV3<TConfig>;

  /**
   * Trusted billing context bound to this execution.
   */
  billing: BillingContext;

  /**
   * Cleanup stack (for executing cleanups after handler completes)
   */
  cleanupStack: Array<CleanupFn>;

  /**
   * Background work registered via `ctx.api.lifecycle.waitUntil(...)`.
   */
  waitUntilPromises: Array<Promise<unknown>>;

  /**
   * Request ID for this execution
   */
  requestId: string;

  /**
   * Trace ID (propagated or new)
   */
  traceId: string;

  /**
   * Span ID (unique to this execution)
   */
  spanId: string;
}

/**
 * Create a full PluginContextV3
 */
export function createPluginContextV3<TConfig = unknown>(
  options: CreateContextOptions,
): CreateContextResult<TConfig> {
  const {
    descriptor,
    platform,
    ui,
    signal,
    eventEmitter,
    pluginInvoker,
    cwd,
    outdir,
    adapterMiddlewares,
  } = options;

  // Sanitize internal forwarded-auth headers before exposing hostContext to plugins or log metadata (S-403.3).
  const sanitizedHostContext = sanitizeHostContext(descriptor.hostContext);

  // 1. Build stable correlation IDs.
  // Preserve incoming request/trace when available to keep cross-node correlation intact.
  const requestId = descriptor.requestId || createId();
  const hostTraceId =
    "traceId" in sanitizedHostContext &&
    typeof sanitizedHostContext.traceId === "string"
      ? sanitizedHostContext.traceId
      : undefined;
  const descriptorMeta = descriptor as unknown as Record<string, unknown>;
  const traceId =
    (typeof descriptorMeta.traceId === "string"
      ? descriptorMeta.traceId
      : undefined) ||
    hostTraceId ||
    requestId;
  const spanId =
    (typeof descriptorMeta.spanId === "string"
      ? descriptorMeta.spanId
      : undefined) || createId();
  const invocationId =
    (typeof descriptorMeta.invocationId === "string"
      ? descriptorMeta.invocationId
      : undefined) || spanId;
  const executionId =
    typeof descriptorMeta.executionId === "string"
      ? descriptorMeta.executionId
      : undefined;

  // 2. Create cleanup stack and waitUntil tracker
  const cleanupStack: Array<CleanupFn> = [];
  const waitUntilPromises: Array<Promise<unknown>> = [];

  // 3. Create trace context (no parent tracking in V3)
  const trace = createTraceContext({
    traceId,
    spanId,
    parentSpanId: undefined,
    logger: platform.logger,
  });

  // 4. Resolve security mode, ExecutionScope (INV-14 namespace only), and trusted BillingContext.
  const hostSecured =
    (sanitizedHostContext.host === 'rest' && sanitizedHostContext.securedMode === true) ||
    (sanitizedHostContext.host === 'ws' && sanitizedHostContext.securedMode === true);
  const mode =
    descriptor.mode ??
    (hostSecured || process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET)
      ? 'secured'
      : 'local');
  const executionScope = normalizeExecutionScope({
    mode,
    tenantId: descriptor.tenantId,
    projectId: descriptor.projectId,
    userId: descriptor.userId ?? (typeof descriptorMeta.userId === 'string' ? descriptorMeta.userId : undefined),
    actorType: 'plugin',
    principalId: descriptor.pluginId,
  });
  const platformMeta = getPlatformQuotaMetadata(platform);
  const resolvedInstallationId =
    options.installationId ??
    platformMeta?.installationId ??
    process.env.KB_INSTALLATION_ID ??
    'default';
  const billing =
    options.billing ??
    resolveBillingContext({
      installationId: resolvedInstallationId,
      mode,
      tenantId: descriptor.tenantId,
      projectId: descriptor.projectId,
      userId: descriptor.userId ?? (typeof descriptorMeta.userId === 'string' ? descriptorMeta.userId : undefined),
      caller: descriptor.caller,
      executingPluginId: descriptor.pluginId,
      executionId,
    });
  const extendedPlatformForQuota = platform as PlatformServices & {
    readonly quotaEngine?: QuotaGovernanceEngine;
    readonly quotas?: IQuotasClient;
  };
  const quotaEngine =
    options.quotaEngine ??
    extendedPlatformForQuota.quotaEngine ??
    getPlatformQuotaEngine(platform);
  const isRemoteOrContainerEnv =
    descriptor.executionHostType === 'cloud' ||
    options.environment?.KB_EXECUTION_ENVIRONMENT === 'container' ||
    options.environment?.KB_EXECUTION_ENVIRONMENT === 'remote' ||
    options.environment?.KB_RUNTIME_CONTAINER === 'true';
  const shouldApplyFsQuotaDefaults =
    mode === 'secured' ||
    isRemoteOrContainerEnv ||
    options.strictFilesystemPermissions === true ||
    options.fsLimits !== undefined;
  const quotaExecutionHandle =
    options.quotaExecutionHandle ??
    (shouldApplyFsQuotaDefaults
      ? createQuotaExecutionHandle(billing)
      : undefined);

  // 4.1. Create runtime API (sandboxed fs, fetch, env)
  const runtime = createRuntimeAPI({
    pluginId: descriptor.pluginId,
    permissions: descriptor.permissions,
    cwd,
    outdir,
    environment: options.environment,
    strictFilesystemPermissions: options.strictFilesystemPermissions,
    maxSingleWriteBytes: options.fsLimits?.maxSingleWriteBytes,
    runWriteBytes: options.fsLimits?.runWriteBytes,
    quotaExecutionHandle,
    billing,
    quotaEngine,
  });

  // 5. Apply adapter middlewares + permission governance to platform services.
  // Middlewares run first (in slot/priority order), governance wraps last.
  // IMPORTANT: Must be done BEFORE passing platform to handlers.
  const scopedPlatform = Object.create(platform) as PlatformServices;
  if (platform.analyticsReadHost && descriptor.analyticsReadScope) {
    Object.defineProperty(scopedPlatform, 'analytics', {
      value: bindPluginAnalytics(platform.analytics, platform.analyticsReadHost, descriptor.analyticsReadScope), enumerable: true,
    });
  }
  if (platform.activityHost) {
    Object.defineProperty(scopedPlatform, 'activity', {
      value: bindPluginActivity(platform.activityHost, descriptor.activityScope ?? ''), enumerable: true,
    });
  }
  const caller = materializeCallerContext({
    pluginId: descriptor.pluginId,
    mode,
    caller: descriptor.caller,
    executionScope,
  });
  const allowPersonalMcp = isEligibleForPersonalMcp(descriptor, descriptor.caller, mode);
  const isAutomation = isAutomationMcpCaller(descriptor, descriptor.caller);
  const mcpAuthHeaders = extractSafeCallerAuthHeaders(descriptor.hostContext);
  const quotasClient =
    options.quotas ??
    extendedPlatformForQuota.quotas ??
    (quotaEngine ? createHostQuotasClient(quotaEngine, billing) : undefined);

  const mergedUsagePricing = options.usagePricing ?? platformMeta?.usagePricing;
  const mergedLlmQuotaOptions =
    mergedUsagePricing || platformMeta?.usesQueuedLlm || platformMeta?.llmModel || options.llmQuotaOptions
      ? {
          ...(platformMeta?.llmModel ? { pinnedModel: platformMeta.llmModel } : {}),
          ...(mergedUsagePricing ? { analyticsPricing: mergedUsagePricing } : {}),
          ...(platformMeta?.usesQueuedLlm ? { usesQueuedLlm: true } : {}),
          ...(options.llmQuotaOptions ?? {}),
        }
      : undefined;

  const governedPlatform = applyPluginGovernance(
    scopedPlatform,
    descriptor.permissions,
    descriptor.pluginId,
    adapterMiddlewares ?? [],
    undefined,
    undefined,
    options.alreadyGoverned ? undefined : executionScope,
    options.alreadyGoverned === true,
    { allowPersonalMcp, isAutomation, mcpAuthHeaders },
    {
      billing,
      ...(quotaEngine ? { quotaEngine } : {}),
      ...(quotasClient ? { quotas: quotasClient } : {}),
      ...(quotaExecutionHandle ? { quotaExecutionHandle } : {}),
      ...(mergedUsagePricing ? { usagePricing: mergedUsagePricing } : {}),
      ...(mergedLlmQuotaOptions ? { llmQuotaOptions: mergedLlmQuotaOptions } : {}),
    },
  );

  // 5.1. Enrich logger with host context (observability fields)
  const loggerMeta = getLoggerMetadataFromHost(sanitizedHostContext);
  const resolvedActorType =
    mode === 'local'
      ? 'local'
      : caller.principalType === 'platform-app' || caller.principalType === 'machine'
        ? 'machine'
        : caller.principalType === 'automation'
          ? 'automation'
          : 'user';
  const protectedLogger = createContextLogger(governedPlatform.logger, {
    applicationId: String(loggerMeta.applicationId ?? "plugin-runtime"),
    serviceId: String(loggerMeta.serviceId ?? "plugin-runtime"),
    instanceId: String(loggerMeta.instanceId ?? `${process.pid}`),
    layer: String(loggerMeta.layer ?? sanitizedHostContext.host),
  })
    .with({
      ...loggerMeta,
      tenantId: executionScope.tenantId,
      projectId: executionScope.projectId,
      actorId: caller.userId ?? caller.principalId,
      actorType: resolvedActorType,
      executorType: 'plugin',
      executorId: descriptor.pluginId,
      requestId,
      traceId,
      spanId,
      invocationId,
      executionId,
      handlerId: descriptor.handlerId,
    })
    .forPlugin({ pluginId: descriptor.pluginId });

  // 5.2. If eventEmitter provided (workflow host), wrap logger to also stream log calls as events
  const finalLogger = eventEmitter
    ? createStreamingLogger(protectedLogger, eventEmitter)
    : protectedLogger;

  // 5.3. If eventEmitter provided, also wrap UI to stream ui.info/warn/error/write calls
  const streamedUI = eventEmitter ? createStreamingUI(ui, eventEmitter) : ui;
  const finalUI = descriptor.hostType === "cli"
    ? {
        ...streamedUI,
        json: () => { throw commandUIContractViolation('json'); },
        error: () => { throw commandUIContractViolation('error'); },
      }
    : streamedUI;

  const configResolver = getExecutionConfigResolver();
  const eligibleConfigUserId = resolveEligibleConfigUserId(
    descriptor,
    caller,
    executionScope.userId,
  );
  const scopedConfig = createExecutionScopedConfig({
    descriptor,
    upstreamConfig: governedPlatform.config,
    initialSnapshot: options.resolvedConfigSnapshot,
    hasInitialSnapshot: options.hasResolvedConfigSnapshot,
    resolveSnapshot: configResolver && descriptor.configSection
      ? () => configResolver({
          descriptor,
          configSection: descriptor.configSection!,
          cwd,
          platformRoot: options.platformRoot,
          mode,
          tenantId: executionScope.tenantId,
          projectId: executionScope.projectId,
          userId: eligibleConfigUserId,
        })
      : undefined,
  });

  const enrichedPlatform: PluginServices = {
    ...governedPlatform,
    config: scopedConfig.config,
    logger: finalLogger,
  };
  if (quotasClient) {
    Object.defineProperty(enrichedPlatform, 'quotas', {
      value: quotasClient,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }

  // 6. Create plugin API
  // Use governed cache so permissions are enforced for api.state
  const finalOutdir = outdir ?? `${cwd}/.kb/output`;

  // These optional services exist on PlatformContainer but are not declared on
  // PlatformServices (IPlatformAdapters), which only covers core adapter fields.
  // We narrow via a local intersection using the exact types expected by CreatePluginAPIOptions.
  const extendedPlatform = platform as PlatformServices & {
    processExecutor?: CreatePluginAPIOptions["processExecutor"];
    hasResourceBroker?: boolean;
    workflows?: CreatePluginAPIOptions["workflowEngine"];
    environmentManager?: CreatePluginAPIOptions["environmentManager"];
    workspaceManager?: CreatePluginAPIOptions["workspaceManager"];
    snapshotManager?: CreatePluginAPIOptions["snapshotManager"];
  };

  const hasStateCacheAccess =
    Boolean(descriptor.permissions.platform?.cache) ||
    Boolean(descriptor.permissions.state?.namespaces?.length);
  const stateCache =
    hasStateCacheAccess && scopedPlatform.cache
      ? {
          get: <T>(key: string) => scopedPlatform.cache.get<T>(key),
          set: <T>(key: string, value: T, ttl?: number) => scopedPlatform.cache.set(key, value, ttl),
          delete: (key: string) => scopedPlatform.cache.delete(key),
          clear: (pattern?: string) => scopedPlatform.cache.clear(pattern),
          zadd: (key: string, score: number, member: string) => scopedPlatform.cache.zadd(key, score, member),
          zrangebyscore: (key: string, min: number, max: number) => scopedPlatform.cache.zrangebyscore(key, min, max),
          zrem: (key: string, member: string) => scopedPlatform.cache.zrem(key, member),
          setIfNotExists: <T>(key: string, value: T, ttl?: number) => scopedPlatform.cache.setIfNotExists(key, value, ttl),
        }
      : enrichedPlatform.cache;

  const api = createPluginAPI({
    pluginId: descriptor.pluginId,
    handlerId: descriptor.handlerId,
    tenantId: executionScope.tenantId,
    projectId: executionScope.projectId,
    userId: executionScope.userId,
    scope: executionScope,
    billing,
    alreadyScopedCache: options.alreadyGoverned === true,
    cwd,
    outdir: finalOutdir,
    permissions: descriptor.permissions,
    processExecutor: extendedPlatform.processExecutor,
    processIdentity: {
      executionId: executionId ?? requestId,
      requestId,
      pluginId: descriptor.pluginId,
      handlerId: descriptor.handlerId,
      tenantId: descriptor.tenantId,
    },
    signal,
    cache: stateCache,
    eventEmitter,
    pluginInvoker,
    // Access workflows from platform container (if available)
    workflowEngine: extendedPlatform.workflows,
    // Jobs/Cron use HTTP client to Workflow Service (microservices architecture)
    workflowServiceUrl: process.env.KB_WORKFLOW_SERVICE_URL,
    // Environment lifecycle goes through runtime EnvironmentManager when available.
    // Returns undefined on proxy/minimal platforms where these services are absent.
    environmentManager: extendedPlatform.environmentManager,
    workspaceManager: extendedPlatform.workspaceManager,
    snapshotManager: extendedPlatform.snapshotManager,
    analytics: enrichedPlatform.analytics,
    eventBus: enrichedPlatform.eventBus,
    logger: enrichedPlatform.logger,
    cleanupStack,
    waitUntilPromises,
  });

  // 7. Assemble full context
  // Platform services passed through with enriched logger
  const context: PluginContextV3<TConfig> = {
    // Metadata
    host: descriptor.hostType,
    requestId,
    pluginId: descriptor.pluginId,
    pluginVersion: descriptor.pluginVersion,
    tenantId: executionScope.tenantId,
    projectId: executionScope.projectId,
    runtimeMode: mode,
    ...(descriptor.executionHostType ? { executionHostType: descriptor.executionHostType } : {}),
    cwd,
    outdir: finalOutdir,
    config: scopedConfig.getCachedSnapshot() as TConfig | undefined,
    caller,

    // Cancellation
    signal,
    ...(eventEmitter ? {
      onProcessStarted: async (identity: ProcessIdentity) => {
        await eventEmitter('process.started', identity);
      },
    } : {}),

    // Tracing
    trace,

    // Host-specific
    hostContext: sanitizedHostContext,

    // Services
    ui: finalUI,
    platform: enrichedPlatform, // ← Platform with enriched logger
    runtime,
    api,
  };

  return {
    context,
    billing,
    cleanupStack,
    waitUntilPromises,
    requestId,
    traceId,
    spanId,
  };
}

function isInternalForwardedHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'x-internal-secret' || lower.startsWith('x-kb-auth-');
}

function sanitizeHostContext(hostContext: HostContext): HostContext {
  if (!('headers' in hostContext) || !hostContext.headers || typeof hostContext.headers !== 'object') {
    return hostContext;
  }
  const sanitizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostContext.headers)) {
    if (!isInternalForwardedHeaderName(key)) {
      sanitizedHeaders[key] = value;
    }
  }
  return {
    ...hostContext,
    headers: sanitizedHeaders,
  };
}

function createReadonlyPermissionSet(permissions: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>(permissions);
  const denyMutation = (): never => {
    throw new TypeError('PluginCallerContext.permissions is read-only.');
  };
  Object.defineProperties(set, {
    add: { value: denyMutation, writable: false, configurable: false },
    delete: { value: denyMutation, writable: false, configurable: false },
    clear: { value: denyMutation, writable: false, configurable: false },
  });
  return Object.freeze(set);
}

export function materializeCallerContext(input: {
  pluginId: string;
  mode: 'local' | 'secured';
  caller?: PluginCallerDescriptor;
  executionScope: { tenantId: string; projectId?: string; userId?: string };
}): PluginCallerContext {
  const fallbackDescriptor: PluginCallerDescriptor =
    input.mode === 'local'
      ? {
          authenticated: true,
          principalId: 'local-admin',
          principalType: 'local',
          tenantId: input.executionScope.tenantId,
          projectId: input.executionScope.projectId,
          userId: input.executionScope.userId,
          permissions: [WILDCARD_PERMISSION],
        }
      : {
          authenticated: false,
          principalId: 'anonymous',
          principalType: 'user',
          tenantId: input.executionScope.tenantId,
          projectId: input.executionScope.projectId,
          permissions: [],
        };

  const resolved = input.caller ?? fallbackDescriptor;
  const backingSet = new Set<string>(resolved.permissions);
  const readonlyPermissions = createReadonlyPermissionSet(resolved.permissions);
  const projectId = resolved.projectId ?? input.executionScope.projectId;
  const userId = resolved.userId ?? input.executionScope.userId;

  const hasPermission = (permissionId: string): boolean =>
    permissionSetAllows(backingSet, permissionId, input.pluginId);

  const requirePermission = (permissionId: string): void => {
    const canonicalPermission = resolvePluginPermissionId(input.pluginId, permissionId);
    if (!permissionSetAllows(backingSet, canonicalPermission)) {
      throw callerPermissionDenied(canonicalPermission);
    }
  };

  const callerContext: PluginCallerContext = {
    authenticated: Boolean(resolved.authenticated),
    principalId: resolved.principalId,
    principalType: resolved.principalType,
    ...(resolved.source !== undefined ? { source: resolved.source } : {}),
    ...(resolved.assurance !== undefined ? { assurance: resolved.assurance } : {}),
    tenantId: resolved.tenantId || input.executionScope.tenantId,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    permissions: readonlyPermissions,
    ...(resolved.policyRevision !== undefined ? { policyRevision: resolved.policyRevision } : {}),
    hasPermission,
    requirePermission,
  };

  return Object.freeze(callerContext);
}

function callerPermissionDenied(permission: string): Error & {
  code: 'KB_AUTH_FORBIDDEN';
  httpStatus: 403;
  statusCode: 403;
  hint: string;
  details: { readonly permission: string };
  envelope: ReturnType<typeof createErrorEnvelope>;
} {
  const envelope = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
    details: { permission },
  });
  return Object.assign(new Error(envelope.message), {
    name: 'CallerPermissionError',
    code: 'KB_AUTH_FORBIDDEN' as const,
    httpStatus: 403 as const,
    statusCode: 403 as const,
    hint: envelope.hint,
    details: { permission },
    envelope,
  });
}

function commandUIContractViolation(method: 'json' | 'error'): Error & { code: string; hint: string } {
  const envelope = createErrorEnvelope('KB_PLUGIN_CONTRACT_VIOLATION', {
    message: `Plugin command called ctx.ui.${method}().`,
  });
  return Object.assign(new Error(envelope.message), {
    code: envelope.code,
    hint: envelope.hint,
  });
}
