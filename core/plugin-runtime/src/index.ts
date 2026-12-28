/**
 * @kb-labs/plugin-runtime
 *
 * V3 Plugin System Runtime - Context factory, sandboxed shims, and APIs.
 */

// Context
export {
  createPluginContextV3,
  materializeCallerContext,
  createExecutionScopedConfig,
  freezeConfigSnapshot,
  getExecutionConfigResolver,
  resolveEligibleConfigUserId,
  setExecutionConfigResolver,
  createTraceContext,
  createStreamingUI,
  type CreateContextOptions,
  type CreateContextResult,
  type ExecutionConfigResolver,
  type ExecutionConfigResolverInput,
  type CreateTraceContextOptions,
} from './context/index.js';

// Runtime (sandboxed shims)
export {
  createRuntimeAPI,
  createFSShim,
  createFetchShim,
  createEnvShim,
  type CreateFSShimOptions,
  type CreateRuntimeAPIOptions,
} from './runtime/index.js';
export { selectPermittedEnvironment } from './sandbox/environment.js';

// API
export {
  createPluginAPI,
  createLifecycleAPI,
  createStateAPI,
  createArtifactsAPI,
  createShellAPI,
  createEventsAPI,
  createNoopEventsAPI,
  EVENT_PUBLISHER_UNAVAILABLE_CODE,
  EventPublisherUnavailableError,
  createInvokeAPI,
  createNoopInvokeAPI,
  createWorkflowsAPI,
  createNoopWorkflowsAPI,
  createJobsAPI,
  createNoopJobsAPI,
  createEnvironmentAPI,
  createNoopEnvironmentAPI,
  createWorkspaceAPI,
  createNoopWorkspaceAPI,
  createSnapshotAPI,
  createNoopSnapshotAPI,
  executeCleanup,
  type CreatePluginAPIOptions,
  type CreateEventsAPIOptions,
  type DomainEventPublisherFn,
  type EventEmitterFn,
  type PluginInvokerFn,
} from './api/index.js';

// Utils
export {
  createId,
  createShortId,
  extractTraceId,
  createRequestId,
} from './utils/index.js';

// Sandbox
export {
  runInProcess,
  runInSubprocess,
  sanitizeChildEnv,
  assertSafeChildEnvOverrides,
  filterSensitiveHostEnv,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
  PLATFORM_SECRET_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  HOST_SECRET_ENV_KEYS,
  SENSITIVE_HOST_ENV_KEYS,
  SENSITIVE_HOST_ENV_SUFFIXES,
  DANGEROUS_INJECTION_ENV_KEYS,
  DANGEROUS_OVERRIDE_ONLY_ENV_KEYS,
  type RunInProcessOptions,
  type RunInSubprocessOptions,
  type AssertSafeChildEnvOverridesOptions,
} from './sandbox/index.js';

export {
  createDefaultProcessExecutor,
  DarwinProcessBackend,
  LinuxProcessBackend,
  GovernedProcessError,
  BrokeredProcessExecutor,
} from './process/index.js';

// Platform governance
export {
  computeAllowedIpcAdapters,
  createHostGovernedIpcPlatform,
  type HostGovernedIpcPlatform,
} from './platform/host-ipc-governance.js';
export { applyPluginGovernance } from './platform/pipeline.js';
export { createWSSender, rehydrateWSInput } from './ws/sender.js';
export { resolveAdapterMiddlewares } from './platform/middleware-loader.js';
export type { RawMiddlewareDecl } from './platform/middleware-loader.js';
export type { LoadedMiddleware, PlatformConfig } from './platform/pipeline.js';
export { assemblePlatform, makeAssemblyHook } from './platform/index.js';
export { ADAPTER_REGISTRY_KEYS } from './platform/index.js';
export {
  wrapDocumentDatabase,
  wrapKVStore,
  validateDatabaseGrants,
} from './platform/database-governance.js';
export {
  wrapMcpClient,
  getMcpClientFactory,
  isAutomationMcpCaller,
  setMcpClientFactory,
  type McpAutomationContext,
  type McpClientFactory,
  type McpClientFactoryInput,
} from './platform/mcp-governance.js';
export type { ManifestForGrantValidation } from './platform/database-governance.js';
export {
  normalizeExecutionScope,
  encodeScopeSegment,
  formatCacheScopePrefix,
  formatStorageScopePrefix,
  encodeSqlIdentifierToken,
} from './platform/execution-scope.js';
export type { ExecutionScope, ExecutionScopeInput } from './platform/execution-scope.js';

// Host Wrappers
export {
  wrapCliResult,
  wrapRestResult,
  unwrapRestData,
  normalizeJsonResult,
  type RestResultWithMeta,
} from './host/index.js';

// Re-export contracts for convenience
export type {
  PluginContextV3,
  PluginContextDescriptor,
  HostContext,
  HostType,
  PermissionSpec,
  UIFacade,
  Spinner,
  TraceContext,
  PluginServices,
  PlatformServices,
  RuntimeAPI,
  PluginAPI,
  CleanupFn,
  // Runner types
  RunResult,
  ExecutionMeta,
  // CLI types (for wrapCliResult)
  CommandResult,
  CommandFailure,
  CommandError,
  CommandResultWithMeta,
  StandardMeta,
} from '@kb-labs/plugin-contracts';

// One copy of the platform at runtime (ADR-0048 D5)
export {
  installPlatformResolveHook,
  PlatformDuplicateError,
  isPlatformPackage,
  platformPackageOf,
  type PlatformOverrideDiagnostic,
  type PlatformResolveHook,
  type PlatformResolveHookOptions,
} from './platform-resolve/index.js';
