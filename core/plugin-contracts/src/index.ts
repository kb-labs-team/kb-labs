/**
 * @kb-labs/plugin-contracts
 *
 * V3 Plugin System Contracts - Pure types with 0 runtime dependencies.
 *
 * This package contains all type definitions for the V3 plugin system.
 * It has NO runtime dependencies and can be used safely in any context.
 */

// Context
export type { PluginContextV3, PluginCommandContextV3, PluginCallerContext, ExtractConfig } from "./context.js";

// Host Context
export type {
  HostContext,
  HostType,
  CliHostContext,
  RestHostContext,
  WorkflowHostContext,
  WebhookHostContext,
  CronHostContext,
  WebSocketHostContext,
} from "./host-context.js";

// WebSocket types
export { webSocketFramePrefix, webSocketFrameTopic } from './ws-types.js';
export type {
  WSMessage,
  WSSender,
  WSLifecycleEvent,
  WSInput,
  WSConnectionReference,
  WSInputReference,
} from "./ws-types.js";
export type {
  EventStreamSender,
  EventStreamLifecycleEvent,
  EventStreamInput,
} from "./sse-types.js";

// Logger Metadata
export { getLoggerMetadataFromHost } from "./logger-metadata.js";

// Permissions
export type { PermissionSpec } from "./permissions.js";
export { DEFAULT_PERMISSIONS, restrictActivityPermissions, restrictAnalyticsReadPermissions } from "./permissions.js";
export { matchesPermissionPattern } from "./permission-pattern.js";
export {
  WILDCARD_PERMISSION,
  pluginAccessPermissionId,
  pluginCapabilityPermissionId,
  isPlatformPermissionId,
  resolvePluginPermissionId,
  permissionSetAllows,
} from "@kb-labs/core-contracts";

// CLI manifest declarations
export { CliCommandDeclSchema, CliFlagDeclSchema } from './cli-schema.js';
export type { CliFlagDecl } from './cli-schema.js';

// Execution
export type { ExecutionMeta, RunResult } from "./execution.js";
export type { ExecutionTarget } from "./execution-target.js";

// Plugin Context Descriptor
export type { PluginContextDescriptor, PluginCallerDescriptor } from "./descriptor.js";

// Caller Identity & Service Auth Mode
export type {
  ServiceAuthMode,
  ResolvedServiceAuthMode,
  ResolveServiceAuthModeOptions,
  PluginPrincipalIdentityInput,
  BuildPluginCallerDescriptorInput,
} from "./caller.js";
export {
  isLocalGatewayPrincipal,
  derivePluginPrincipalType,
  derivePluginPrincipalId,
  buildPluginCallerDescriptor,
  isLocalGatewayConfig,
  isSecuredGatewayConfig,
  extractLocalSimulatePermissions,
  resolveServiceAuthMode,
} from "./caller.js";

// UI
export type {
  UIFacade,
  UILogEntry,
  Colors,
  Symbols,
  ColorFunction,
  Spinner,
  TableColumn,
  PromptOptions,
  SelectChoice,
  MultiSelectChoice,
  SideBoxOptions,
  ChainItem,
  OutputSection,
  OutputSectionItem,
  RichOutputSectionItem,
  MessageOptions,
  UIOutput,
  PluginHandlerUIFacade,
} from "./ui.js";
export { InteractiveInputRequiredError, noopUI, renderUIOutputText } from "./ui.js";
export { uiMessageLevelDefaultTitleCases, uiOutputContractCases } from "./ui-output-contract.js";

// Trace
export type {
  TraceContext,
  TraceSpanStatus,
  TraceSpanData,
  TraceEvent,
} from "./trace.js";
export { noopTraceContext } from "./trace.js";

// Errors
export {
  PluginError,
  ProductPluginError,
  PermissionError,
  TimeoutError,
  AbortError,
  ConfigError,
  ValidationError,
  NotFoundError,
  RateLimitError,
  PlatformError,
  isPluginError,
} from "./errors.js";
export { toErrorEnvelope } from "@kb-labs/core-platform";

// Runtime
export type {
  RuntimeAPI,
  FSShim,
  FetchShim,
  EnvShim,
  FileStat,
  DirEntry,
  MkdirOptions,
  RmOptions,
  WriteFileOptions,
  GlobOptions,
} from "./runtime.js";

// Platform
export type {
  PluginServices,
  PlatformServices,
  Logger,
  LLMAdapter,
  LLMOptions,
  LLMResponse,
  EmbeddingsAdapter,
  VectorStoreAdapter,
  VectorSearchResult,
  VectorRecord,
  VectorFilter,
  CacheAdapter,
  StorageAdapter,
  AnalyticsAdapter,
} from "./platform.js";

// Platform context (AsyncLocalStorage)
export { platformContext } from "./platform-context.js";

// Runtime context (AsyncLocalStorage) — env, fs, fetch shims
export { runtimeContext } from "./runtime-context.js";

// API
export type {
  PluginAPI,
  InvokeAPI,
  InvokeOptions,
  StateAPI,
  ArtifactsAPI,
  ArtifactInfo,
  ShellAPI,
  ExecResult,
  ExecOptions,
  EventsAPI,
  PublishDomainEventInput,
  PublishDomainEventResult,
  LifecycleAPI,
  CleanupFn,
} from "./api.js";

// Workflows API
export type {
  WorkflowsAPI,
  WorkflowRunOptions,
  WorkflowWaitOptions,
  WorkflowStatus,
  WorkflowRunStatus,
  WorkflowListFilter,
} from "./workflows-api.js";

// Jobs API
export type {
  JobsAPI,
  JobSubmission,
  JobStatus,
  JobStatusInfo,
  JobListFilter,
  JobWaitOptions,
} from "./jobs-api.js";

// Cron API
export type {
  CronAPI,
  CronRegistration,
  CronStatus,
  CronInfo,
} from "./cron-api.js";

// Environment API
export type {
  EnvironmentAPI,
  EnvironmentStatus,
  EnvironmentResources,
  EnvironmentLeaseInfo,
  EnvironmentEndpointInfo,
  EnvironmentCreateRequest,
  EnvironmentInfo,
  EnvironmentStatusInfo,
} from "./environment-api.js";

// Workspace API
export type {
  WorkspaceAPI,
  WorkspaceStatus,
  WorkspaceMountInfo,
  WorkspaceMaterializeRequest,
  WorkspaceInfo,
  WorkspaceAttachRequest,
  WorkspaceAttachmentInfo,
  WorkspaceStatusInfo,
} from "./workspace-api.js";

// Snapshot API
export type {
  SnapshotAPI,
  SnapshotStatus,
  SnapshotCaptureRequest,
  SnapshotInfo,
  SnapshotRestoreRequest,
  SnapshotRestoreInfo,
  SnapshotStatusInfo,
  SnapshotGarbageCollectRequest,
  SnapshotGarbageCollectInfo,
} from "./snapshot-api.js";

// Job Context
export type { JobContext, JobHandler } from "./job-context.js";

// Handlers
export type {
  CommandHandler,
  CommandDefinition,
  CommandResult,
  CommandFailure,
  CommandError,
  CommandResultWithMeta,
  StandardMeta,
  RestHandler,
  RestRequest,
  RestResponse,
  RestDefinition,
  WorkflowHandler,
  WorkflowDefinition,
  WebhookHandler,
  WebhookDefinition,
} from "./handlers.js";

// Canonical execution failure taxonomy used by command and workflow hosts.
export type {
  ClassifiedFailure,
  FailureClassificationContext,
  FailureInfo,
  FailureKind,
  RetrySafety,
  FailureSource,
  RetryDecision,
  RetryPolicyConfig,
} from "@kb-labs/core-contracts";

// Runner utilities
export type { ExecutionMetaOptions } from "./runner.js";
export { createExecutionMeta } from "./runner.js";

// Manifest
export type {
  ManifestV3,
  ServiceManifest,
  ServiceCommandDeclaration,
  ServiceCommandRouteDeclaration,
  ServiceCommandInvocationDeclaration,
  ServiceCommandRequestCapability,
  RegisteredServiceCommandOperation,
  ProjectServiceApiDeclaration,
  ProjectServiceDeclaration,
  ServiceRuntime,
  ServiceEnvVar,
  SchemaRef,
  DisplayMetadata,
  PluginDependency,
  PlatformRequirements,
  CliCommandDecl,
  CliGroupMeta,
  RestRouteDecl,
  RestConfig,
  WebSocketChannelDecl,
  WebSocketConfig,
  SseStreamDecl,
  SseConfig,
  WorkflowHandlerDecl,
  WebhookHandlerDecl,
  WebhookAuthConfig,
  WebhookAuthSecret,
  WebhookAuthHmac,
  WebhookAuthCustom,
  WebhookChallengeConfig,
  JobHandlerDecl,
  JobsConfig,
  CronDecl,
  SetupSpec,
  ErrorSpec,
  PluginRbacDefaultGrant,
  PluginRbacPermissionDecl,
  PluginRbacConfig,
  ManifestRbacValidationResult,
  HandlerWorkspaceMode,
  EventJsonValue,
  EventPayloadSchema,
  PluginEventSampleVariant,
  PluginEventGranularity,
  PluginEventDeprecation,
  PluginEventExport,
} from "./manifest.js";
export {
  RESERVED_PLATFORM_EVENT_PREFIXES,
  RESERVED_SYSTEM_EVENT_PREFIXES,
  BUILTIN_PLUGIN_NAMESPACE_OWNERS,
  EVENT_TYPE_PATTERN,
  MAX_EVENT_TYPE_LENGTH,
  MAX_EVENT_DECLARATIONS_PER_PLUGIN,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_SCHEMA_BYTES,
  MAX_EVENT_SAMPLE_BYTES,
  MAX_EVENT_REQUEST_KEY_LENGTH,
  derivePluginEventNamespace,
  validateEventType,
  matchesEventTopic,
  isReservedEventNamespace,
  isReservedSystemEventType,
  isNamespaceOwnedByPlugin,
  isEventPublishPermitted,
  validatePluginEventExports,
} from "./events-policy.js";
export type {
  EventTypeValidationResult,
  EventPublishPermissionOptions,
  PluginEventValidationIssue,
} from "./events-policy.js";
export { normalizeServiceCommandInput } from './service-command-invocation.js';
export type { ServiceCommandInputSources, ServiceCommandInputResult } from './service-command-invocation.js';
export {
  collectProjectServiceDeclarations,
  validateProjectServiceDeclarations,
  ProjectServiceManifestError,
} from "./project-service-manifest.js";
export {
  isManifestV3,
  isServiceManifest,
  getHandlerPath,
  getHandlerPermissions,
  getHandlerWorkspaceMode,
  getSurfaceRequiredPermissions,
  validateManifestRbacDeclarations,
  resolvePluginBasePath,
} from "./manifest.js";
export type { PluginBasePathManifest, PluginRouteSurface } from "./manifest.js";
export {
  parseManifest,
  validateManifest,
  resolveHeaderPolicy,
} from "./manifest-loader.js";

// Studio V2 (Module Federation pages)
export {
  STUDIO_NAVIGATION_SECTIONS,
  normalizeStudioNavigationSection,
  SUPPORTED_STUDIO_LOCALES,
  isValidBcp47LocaleTag,
  normalizeStudioLocale,
  sanitizePluginI18nDictionary,
  mergePluginI18nDictionaries,
} from "./studio.js";
export type {
  StudioConfig,
  StudioNavigationConfig,
  StudioNavigationSection,
  StudioPageEntry,
  StudioMenuEntry,
  StudioPanelEntry,
  StudioSettingsRef,
  StudioPanelDestination,
  StudioPanelProps,
  StudioAttention,
  StudioAttentionModule,
  StudioSurfaceProvider,
  StudioSurfacePlacement,
  StudioSurfaceEntry,
  StudioSurfaceDescriptor,
  StudioPluginEntryV2,
  StudioRegistryV2,
  SupportedStudioLocale,
  LocalePreference,
  PluginI18nManifest,
  PluginI18nManifestOverlay,
  PluginI18nErrorEntry,
  PluginI18nDictionaryV1,
  StudioPluginI18nV2,
  StudioManifestI18nBundleV1,
  LocalizedText,
} from "./studio.js";

// CLI Command Archetypes (opt-in interfaces for plugin authors)
export type {
  ArchetypeInput,
  MutateOperation,
  MutateIntent,
  ExecuteIntent,
  MutateHandler,
  ExecuteHandler,
} from "./archetypes.js";

export * from './catalog.js';
export { mergeOpenAPISpecs } from './openapi-merge.js';
export { captureProcessIdentity, captureProcessIdentitySync, isProcessIdentityAlive, isProcessIdentity, sameProcessIdentity } from './process-identity.js';
export type { ProcessIdentity } from './process-identity.js';

// Pure UIKit REST response data contracts (shared by @kb-labs/sdk and @kb-labs/studio-ui-kit)
export type {
  TableRow,
  TableData,
  SelectOptionItem,
  SelectData,
  MetricData,
  ListItem,
  ListData,
} from './ui-data-contracts.js';
