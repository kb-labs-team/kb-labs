/**
 * @kb-labs/sdk/contracts
 *
 * Stable contract surface used by SDK consumers.
 */

// Core contract types
export type {
  PluginContextV3,
  PluginCommandContextV3,
  PluginContextDescriptor,
  HostContext,
  HostType,
  PermissionSpec,
  UIFacade,
  PluginHandlerUIFacade,
  Colors,
  ColorFunction,
  SideBoxOptions,
  OutputSection,
  PlatformServices,
  RuntimeAPI,
  PluginAPI,
  ClassifiedFailure,
  FailureClassificationContext,
  FailureInfo,
  FailureKind,
  RetrySafety,
  FailureSource,
  RetryDecision,
  RetryPolicyConfig,
  ExecutionTarget,
  CleanupFn,
  ShellAPI,
  ExecResult,
  ExecOptions,
  ManifestV3,
  HandlerWorkspaceMode,
  WebSocketHostContext,
  WSMessage,
  WSSender,
  WSLifecycleEvent,
  WSInput,
  WorkspaceInfo,
  WorkspaceMaterializeRequest,
} from '@kb-labs/plugin-contracts';

export type {
  CommandResult,
  CommandFailure,
  CommandError,
} from '@kb-labs/plugin-contracts';

// Runtime contract helpers
export {
  DEFAULT_PERMISSIONS,
  getLoggerMetadataFromHost,
  noopUI,
  noopTraceContext,
  isManifestV3,
  getHandlerPath,
  getHandlerPermissions,
  getHandlerWorkspaceMode,
  parseManifest,
  validateManifest,
  resolveHeaderPolicy,
  createExecutionMeta,
} from '@kb-labs/plugin-contracts';
