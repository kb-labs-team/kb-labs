/**
 * @module @kb-labs/core-platform
 * Pure abstractions for KB Labs platform.
 *
 * This package contains ONLY interfaces - no implementations with external dependencies.
 * All implementations are in the noop/ submodule or in separate adapter packages.
 *
 * @example
 * ```typescript
 * // Import adapter interfaces
 * import type { IAnalytics, IVectorStore, ILLM } from '@kb-labs/core-platform';
 *
 * // Import core feature interfaces
 * import type { IWorkflowEngine, IJobScheduler } from '@kb-labs/core-platform';
 *
 * // Import NoOp stubs (throw on use)
 * import { NoOpAnalytics, NoOpLLM } from '@kb-labs/core-platform/noop';
 * // Import InMemory implementations (honest in-process fallbacks)
 * import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
 * ```
 */

// ═══════════════════════════════════════════════════════════════════════════
// ERRORS
// ═══════════════════════════════════════════════════════════════════════════

export { AdapterUnavailableError, AdapterCredentialsMissingError, AdapterOperationError, AdapterConfigError, AdapterProjectScopeError, getAdapterConfigurationCommand, PlatformConfigError, PlatformLayoutContractError, ServicePortConfigError } from "./errors.js";
export type { TypedPlatformError } from "./errors.js";
export { resolveCliHandlerPath } from './resolve-cli-handler.js';
export { getHostServiceAddress, HostServiceAddressError } from "./host-service-address.js";
export { PLATFORM_AUDIT_COLLECTION, PlatformAuditStore } from './audit-store.js';
export type { AuthAuditInput, McpToolCallAuditInput, PlatformAuditEvent } from './audit-store.js';
export type { HostServiceEnvironment, HostServiceId } from "./host-service-address.js";
export { GATEWAY_SERVICE_NETWORK, resolveCliGatewayAddress, resolveCliGatewayTarget, readInstalledPlatformIdentity, resolveGatewayServiceAddress, resolveServiceListenAddress } from "./service-listen-address.js";
export type { CliGatewayAddress, CliGatewayTarget } from "./service-listen-address.js";
export type {
  ResolvedServiceListenAddress,
  ServiceNetworkSettings,
} from "./service-listen-address.js";
export * from "./error-envelope/index.js";
export * from "./http-failure/index.js";

// ═══════════════════════════════════════════════════════════════════════════
// ADAPTER DEFAULTS — per-slot fallback policy (consulted by the loader)
// ═══════════════════════════════════════════════════════════════════════════

export { ADAPTER_DEFAULTS } from "./adapter-defaults.js";
export type {
  AdapterSlot,
  AdapterDefault,
  DefaultFallbackMode,
} from "./adapter-defaults.js";

// ═══════════════════════════════════════════════════════════════════════════
// ADAPTER STATUS — read-only global registry shared with core-runtime
// ═══════════════════════════════════════════════════════════════════════════

export {
  getAdapterStatusStore,
  getAdapterStatus,
  getAdapterStatusFor,
  resetAdapterStatus,
} from "./adapter-status.js";
export type {
  AdapterMode,
  AdapterStatusReason,
  AdapterSlotStatus,
} from "./adapter-status.js";

// ═══════════════════════════════════════════════════════════════════════════
// MONITORING — pure snapshot/degraded helpers reading platform singleton
// ═══════════════════════════════════════════════════════════════════════════

export {
  getMonitoringSnapshot,
  getDegradedStatus,
} from "./monitoring.js";
export type {
  MonitoringSnapshot,
  MonitoringOptions,
  DegradedLevel,
  DegradedStatus,
  DegradedOptions,
} from "./monitoring.js";

// ═══════════════════════════════════════════════════════════════════════════
// ADAPTER INTERFACES (replaceable implementations via kb.config.json)
// ═══════════════════════════════════════════════════════════════════════════

export type { PlatformDataContext } from "./adapters/platform-data.js";
export type {
  AdapterManifest,
  AdapterType,
  AdapterDependency,
  AdapterExtension,
  AdapterCapabilities,
  AdapterFactory,
  AdapterMiddlewareDecl,
  RawMiddlewareDecl,
} from "./adapters/adapter-manifest.js";
export { adapterManifestProvidesSlot } from "./adapters/adapter-manifest.js";
export { declaredManifestPath, loadAdapterManifest, resolveAdapterManifestModulePath, resolveInstalledAdapterPackageRoot } from "./adapters/adapter-manifest-loader.js";
export {
  MARKETPLACE_TRUST_SCHEMA,
  computePermissionsFingerprint,
  emptyMarketplaceTrustStore,
  entryRequiresTrustApproval,
  evaluatePackageTrust,
  extractPermissionLabels,
  findMatchingTrustGrant,
  getInstalledAdapterTrustBlockReason,
  isPluginExecutionApprovedForRoots,
  readMarketplaceTrustStore,
  resolveMarketplaceTrustStorePath,
  revokeMarketplaceTrustGrant,
  upsertMarketplaceTrustGrant,
  writeMarketplaceTrustStore,
} from "./adapters/marketplace-trust.js";
export type {
  MarketplaceTrustGrant,
  MarketplaceTrustScope,
  MarketplaceTrustStore,
  PackageTrustTier,
  TrustDriftReason,
  TrustEvaluationInput,
  TrustEvaluationResult,
  TrustGrantMode,
} from "./adapters/marketplace-trust.js";
export { ENTITY_MANIFEST_KINDS, manifestKindFromSchema } from "./entity-manifest-kind.js";
export type { EntityManifestKind } from "./entity-manifest-kind.js";
export type { AdapterManifestLoadResult, AdapterManifestSource } from "./adapters/adapter-manifest-loader.js";

export type { IAnalytics } from "./adapters/analytics.js";
export { assertLLMReasoningEffort } from "./adapters/llm.js";

export type {
  IVectorStore,
  VectorRecord,
  VectorSearchResult,
  VectorFilter,
} from "./adapters/vector-store.js";

export type {
  ILLM,
  LLMOptions,
  LLMResponse,
  LLMExecutionPolicy,
  LLMCachePolicy,
  LLMStreamPolicy,
  LLMCacheMode,
  LLMCacheScope,
  LLMStreamMode,
  LLMProtocolCapabilities,
  LLMReasoningEffort,
  LLMCapabilityOptions,
  LLMCacheCapability,
  LLMStreamCapability,
  LLMCacheDecisionTrace,
  LLMTool,
  LLMToolCall,
  LLMMessage,
  LLMToolCallOptions,
  LLMToolCallResponse,
  LLMRequestMetadata,
} from "./adapters/llm.js";

// LLM Types (tiers, capabilities, routing)
export type {
  LLMTier,
  LLMCapability,
  UseLLMOptions,
  LLMResolution,
  LLMAdapterBinding,
  ILLMRouter,
} from "./adapters/llm-types.js";
export { TIER_ORDER, isTierHigher, isTierLower } from "./adapters/llm-types.js";

// PII wrapper
export {
  PIIRedactionLLM,
  createPIIRedactionLLM,
} from "./wrappers/pii-redaction-llm.js";
export type {
  PIIRedactionConfig,
  PIIRedactionMode,
} from "./wrappers/pii-redaction-llm.js";
export {
  IRREVERSIBLE_SECRET_CATEGORIES,
  IRREVERSIBLE_SECRET_PATTERN_NAMES,
  redactSecretsOneWay,
} from "./wrappers/pii-detector.js";

// Analytics wrappers
export { AnalyticsLLM } from "./wrappers/analytics-llm.js";
export { AnalyticsEmbeddings } from "./wrappers/analytics-embeddings.js";
export {
  ScopedAnalytics,
  createScopedAnalytics,
  isScopedAnalytics,
  unwrapScopedAnalytics,
} from "./wrappers/scoped-analytics.js";

export type { IEmbeddings, EmbeddingUsageResult } from "./adapters/embeddings.js";

export type { ICache } from "./adapters/cache.js";

export type {
  IDocumentDatabase,
  IDocumentTransaction,
  BaseDocument,
  DocumentFilter,
  DocumentUpdate,
  FilterOperators,
  FindOptions,
  ProjectOpts,
  SignalOpts,
  EnsureCollectionOpts,
  IndexSpec,
  BulkOp,
  BulkResult,
  IKVStore,
  SetOpts,
} from "./adapters/database.js";

export type { IConfig } from "./adapters/config.js";

export type {
  IMcpClient,
  McpClientScope,
  McpServerSummary,
  McpToolInfo,
  McpToolSearchInput,
  McpToolPage,
  McpToolCallInput,
  McpToolCallResult,
  McpProposalOperation,
  McpServerDefinitionInput,
  McpChangeProposalInput,
  McpProposalReceipt,
  McpRunnerLeaseInput,
  McpRunnerLeaseReceipt,
  McpRunnerLeaseRevokeOptions,
} from "./adapters/mcp.js";

export type { IStorage } from "./adapters/storage.js";

export type {
  ILogger,
  ILogBuffer,
  LogRecord,
  LogQuery,
  LogLevel,
  LogOrigin,
  LogActorType,
  LogOutcome,
  LogExecutorType,
  LogContextField,
} from "./adapters/logger.js";
export { LOG_CONTEXT_FIELDS } from "./adapters/logger.js";

export {
  LOG_PERSISTENCE_ERROR_FLUSH_TIMEOUT_MS,
  DEFAULT_LOG_RETENTION_POLICY,
  DEFAULT_HIGH_RETENTION_EVENT_PATTERNS,
  DEFAULT_HIGH_RETENTION_MAX_AGE_MS,
  buildDefaultLogRetentionRules,
  matchesLogRetentionRule,
  resolveLogRetention,
  computeLogExpiresAt,
} from "./adapters/log-persistence.js";
export type {
  ILogPersistence,
  ILogIngestor,
  CommittedLogIngestItem,
  CommittedLogIngestResult,
  LogPersistenceConfig,
  LogRetentionPolicy,
  LogRetentionRule,
  LogRetentionRuleMatch,
  LogRetentionCandidate,
  ResolvedLogRetention,
} from "./adapters/log-persistence.js";

// Context-aware logging contract
export {
  createContextLogger,
  createProcessRootLogContext,
  registerProcessSensitiveValues,
  withProcessSensitiveValues,
  getRequestSensitiveValues,
  isAgentDiagnosticsEnabled,
  PLATFORM_LOG_FIELDS,
  type IContextLogger,
  type LogContext,
  type LogCorrelationContext,
  type LogDiagnostic,
  type LogEvent,
  type PlatformLogContext,
  type PluginLogContext,
} from "./logging/context.js";
export {
  createSensitiveStreamCapture,
  createSensitiveTextStream,
  createBoundedRedactingLineCapture,
  redactSensitiveText,
  redactLogText,
  stripUnsafeControlChars,
  sanitizeUntrustedLogMeta,
  RESERVED_LOG_KEYS,
  DEFAULT_MAX_LINE_BUFFER_BYTES,
  type SensitiveStreamCapture,
  type SensitiveTextStream,
  type BoundedRedactingLineCaptureOptions,
  type SanitizeUntrustedLogMetaOptions,
} from "./logging/sensitive-stream.js";
export { logUnexpectedCliError } from "./logging/unexpected-error.js";
export {
  createScopedLogReader,
  type LogAccessScope,
  type LogExportResult,
  type ScopedLogReader,
} from "./logging/scoped-log-reader.js";
export {
  logDiagnosticEvent,
  type DiagnosticLogEvent,
  type DiagnosticLogLevel,
  type DiagnosticDomain,
  type DiagnosticOutcome,
} from "./logging/diagnostic-events.js";

// Log reader adapter (read-only interface for querying logs)
export type {
  ILogReader,
  LogQueryOptions,
  LogQueryResult,
  LogSearchOptions,
  LogSearchResult,
  LogStats,
  LogCapabilities,
} from "./adapters/log-reader.js";

export type {
  IEventBus,
  EventHandler,
  Unsubscribe,
} from "./adapters/event-bus.js";

export type {
  IInvoke,
  InvokeRequest,
  InvokeResponse,
} from "./adapters/invoke.js";

// Learning / feedback stores
export type {
  IHistoryStore,
  HistoryRecord,
  HistoryFindOptions,
} from "./learning/history-store.js";

export type {
  IFeedbackStore,
  FeedbackRecord,
  FeedbackType,
} from "./learning/feedback-store.js";

export { MemoryHistoryStore } from "./learning/memory-history-store.js";
export { MemoryFeedbackStore } from "./learning/memory-feedback-store.js";
export {
  FileHistoryStore,
  type FileHistoryStoreOptions,
} from "./learning/file-history-store.js";
export {
  FileFeedbackStore,
  type FileFeedbackStoreOptions,
} from "./learning/file-feedback-store.js";

export type {
  IArtifacts,
  ArtifactMeta,
  ArtifactWriteOptions,
} from "./adapters/artifacts.js";

// Environment lifecycle abstraction (long-lived runtime environments)
export type {
  IEnvironmentProvider,
  EnvironmentStatus,
  EnvironmentResources,
  EnvironmentLease,
  EnvironmentEndpoint,
  CreateEnvironmentRequest,
  ReserveEnvironmentRequest,
  ReservedEnvironment,
  StartEnvironmentRequest,
  EnvironmentExecutionPolicy,
  EnvironmentDescriptor,
  EnvironmentStatusResult,
  EnvironmentProviderCapabilities,
} from "./environment/environment-provider.js";
export {
  EnvironmentProvisioningError,
  EnvironmentTeardownError,
  type EnvironmentProvisioningFailureCause,
} from "./environment/environment-provider.js";

// Workspace lifecycle abstraction
export type {
  IWorkspaceProvider,
  WorkspaceStatus,
  WorkspaceMount,
  MaterializeWorkspaceRequest,
  WorkspaceDescriptor,
  AttachWorkspaceRequest,
  WorkspaceAttachment,
  WorkspaceStatusResult,
  WorkspaceCleanupResult,
  WorkspaceProviderCapabilities,
  WorkspacePatchExport,
  WorkspacePatchExportRequest,
} from "./workspace/workspace-provider.js";

// Snapshot lifecycle abstraction
export type {
  ISnapshotProvider,
  ISnapshotManager,
  SnapshotStatus,
  CaptureSnapshotRequest,
  SnapshotDescriptor,
  RestoreSnapshotRequest,
  RestoreSnapshotResult,
  SnapshotStatusResult,
  SnapshotGarbageCollectRequest,
  SnapshotGarbageCollectResult,
  SnapshotProviderCapabilities,
} from "./snapshot/snapshot-provider.js";

// Full-cycle run state model and event schema
export type {
  RunStatus,
  RunStepStatus,
  RunStepDefinition,
  CreateRunRequest,
  RunRecord,
  RunStepRecord,
  RunEventType,
  RunEvent,
} from "./runs/run-types.js";
export { TERMINAL_RUN_STATUSES } from "./runs/run-types.js";

// ═══════════════════════════════════════════════════════════════════════════
// CORE FEATURE INTERFACES (built-in, not replaceable)
// ═══════════════════════════════════════════════════════════════════════════

export type {
  IWorkflowEngine,
  WorkflowOptions,
  WorkflowRun,
  WorkflowStepRun,
  WorkflowFilter,
  RetryPolicy,
} from "./core/workflow.js";

export type {
  IJobScheduler,
  JobDefinition,
  JobHandle,
  JobStatus,
  JobFilter,
  CronExpression,
} from "./core/jobs.js";

export type {
  ICronManager,
  CronJob,
  CronContext,
  CronHandler,
} from "./core/cron.js";

export type {
  IResourceManager,
  ResourceType,
  ResourceSlot,
  ResourceAvailability,
  TenantQuotas,
} from "./core/resources.js";
export type {
  IPlatformAdapters,
  IPluginAdapters,
} from "./platform-adapters.js";

// ═══════════════════════════════════════════════════════════════════════════
// DISPOSABLE (graceful shutdown lifecycle)

// ═══════════════════════════════════════════════════════════════════════════
// DISPOSABLE (graceful shutdown lifecycle)
// ═══════════════════════════════════════════════════════════════════════════

// IDisposable is exported as `export type` (interface — type-only).
// isDisposable is exported as a plain `export` (runtime function — must survive to JS),
// following the same pattern as TIER_ORDER and TERMINAL_RUN_STATUSES above.
export type { IDisposable } from "./adapters/disposable.js";
export { isDisposable } from "./adapters/disposable.js";

// Notifier
export type {
  NotificationSeverity,
  NotificationAudience,
  NotificationCapability,
  NotificationEvent,
  NotificationFilter,
  INotifierChannel,
  INotifier,
  NotifierDeliveryEvent,
  NotifierChannelConfig,
  NotifierRoutingRule,
  NotifierAdapterOptions,
} from "./adapters/notifier.js";

// Service transport (platform-only — not in ADAPTER_REGISTRY, never reaches plugin context)
export type {
  IServiceTransport,
  ServiceConnectionInfo,
  ProjectServiceConnectionInfo,
  ServiceListenAddress,
  ServiceTransportRequest,
  ServiceTransportResponse,
  ServiceTransportStream,
  ServiceTransportHealth,
} from "./adapters/service-transport.js";

export { resolveKbHome, credentialsFilePath, sessionFilePath, agentConfigPath, agentSocketPath, completionCachePath, projectSettingsFilePath, projectOverlaysDirPath } from './kb-home.js';

export * from './activity-error-envelope.js';
export * from './activity.js';
export * from './activity-runtime.js';

export * from './activity-host.js';

export * from './plugin-activity.js';

export * from './analytics-read-host.js';

export type { UsagePricingConfig, LLMTokenRates, EmbeddingTokenRates, PricingSource, ResolvedLlmFemtoRates, ResolvedEmbeddingFemtoRate } from './usage-pricing.js';
export { resolveLlmFemtoRates, resolveEmbeddingFemtoRate } from './usage-pricing.js';

export type { IPluginAnalytics } from './adapters/analytics.js';

export { isTransientEventTopic, withTransientEventBus } from './transient-event-bus.js';

export {
  PLATFORM_SECRET_ENV_KEYS,
  HOST_SECRET_ENV_KEYS,
  SENSITIVE_HOST_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  SENSITIVE_HOST_ENV_SUFFIXES,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
  filterPlatformSecretEnv,
  filterSensitiveHostEnv,
} from './sandbox-env.js';

export * from './quotas/index.js';
