/**
 * @module @kb-labs/studio-data-client/sources/platform-source
 * Platform configuration, adapter editor, and async host restart contracts (ADR-0066).
 */

import type { PlatformConfigPayload } from '@kb-labs/rest-api-contracts';

export interface PlatformAdminCapabilities {
  adapters: {
    writable: boolean;
    reason?: string;
  };
  restartMode: 'launcher' | 'manual' | 'none';
}

export interface PlatformPendingRestart {
  required: boolean;
  baseRevision?: string;
  stagedRevision?: string;
  changedPaths: string[];
}

export interface PlatformRestartOperation {
  operationId: string;
  status: string;
  interrupt?: boolean;
  priorBootId?: string;
  newBootId?: string;
  targetConfigRevision?: string;
  activeConfigRevision?: string;
  targetVersion?: string;
  runningVersion?: string;
  updateOperationId?: string;
  rolledBack?: boolean;
  failureReason?: string;
  nextCommand?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export type PlatformConfigWithMeta = PlatformConfigPayload & {
  bootId?: string;
  activeConfigRevision?: string;
  capabilities?: PlatformAdminCapabilities;
  pendingRestart?: PlatformPendingRestart;
  lastRestartOperation?: PlatformRestartOperation | null;
};

export interface PlatformAdapterFieldSchema {
  type?: string;
  enum?: unknown[];
  integer?: boolean;
  minimum?: number;
  maximum?: number;
  minimumMessage?: string;
  hint?: string;
  secret?: boolean;
  env?: string;
  description?: string;
  default?: unknown;
}

export interface PlatformAdapterProviderInfo {
  packageName: string;
  id: string;
  name: string;
  description?: string;
  configSchema: Record<string, PlatformAdapterFieldSchema>;
}

export interface PlatformSecretEnvStatus {
  envVar: string;
  ref: string;
  isSet: boolean;
  doctorHint: string;
}

export interface PlatformAdapterSlotEntry {
  slot: string;
  activeBinding: string | string[] | null;
  stagedBinding: string | string[] | null;
  activeOptions: Record<string, unknown>;
  stagedOptions: Record<string, unknown>;
  configSchema: Record<string, PlatformAdapterFieldSchema>;
  secretFields: Record<string, PlatformSecretEnvStatus>;
  installedProviders: PlatformAdapterProviderInfo[];
}

export interface PlatformAdaptersSnapshot {
  schema: string;
  bootId: string;
  activeConfigRevision: string;
  revision: string;
  capabilities: PlatformAdminCapabilities;
  pendingRestart: PlatformPendingRestart;
  lastRestartOperation: PlatformRestartOperation | null;
  slots: PlatformAdapterSlotEntry[];
}

export interface PatchPlatformAdapterInput {
  slot: string;
  binding?: string | null;
  options?: Record<string, unknown>;
  unsetOptionKeys?: string[];
  expectedRevision?: string;
}

export interface PatchPlatformAdapterResult {
  slot: string;
  revision: string;
  activeConfigRevision: string;
  changed: boolean;
  pendingRestart: PlatformPendingRestart;
  changedPaths: string[];
}

export interface TriggerHostRestartResult {
  operationId: string;
  status: string;
  priorBootId: string;
  targetConfigRevision?: string;
  deduplicated?: boolean;
}

export type PlatformDeploymentMode = 'local-managed' | 'container' | 'dev';

export interface PlatformReleaseNotesEntry {
  version: string;
  notes: string;
  publishedAt?: string;
  breaking?: boolean;
}

export interface PlatformCompatibilityMatrixEntry {
  target: string;
  status: 'compatible' | 'requires-update' | 'incompatible';
  reason?: string;
}

export interface PlatformAvailableUpdate {
  targetVersion: string;
  targetSdkVersion?: string;
  channel: string;
  catalogDigest: string;
  upgradeClass: 'drop-in' | 'breaking-migration';
  downloadBytes?: number;
  releaseNotes: PlatformReleaseNotesEntry[];
  compatibilityMatrix?: PlatformCompatibilityMatrixEntry[];
  operatorCommands?: {
    local: string;
    container: string;
  };
}

export interface PlatformCompatibilityPreflight {
  compatible: Array<{ id: string; name: string; kind: 'plugin' | 'adapter'; version: string }>;
  autoUpdatable: Array<{
    id: string;
    name: string;
    kind: 'plugin' | 'adapter';
    fromVersion: string;
    toVersion: string;
  }>;
  pausablePlugins: Array<{
    id: string;
    name: string;
    version: string;
    reason: string;
  }>;
  blockingAdapters: Array<{
    id: string;
    name: string;
    version: string;
    reason: string;
  }>;
}

export interface PlatformUpdatePendingRestart {
  installedVersion: string;
  runningVersion: string;
  services: Array<{ id: string; runningVersion: string }>;
  command: string;
}

export interface PlatformUpdateOperation {
  operationId: string;
  phase: 'staging' | 'pendingRestart' | 'blocked' | 'restarting' | 'verifying' | 'succeeded' | 'rolledBack' | 'failed' | string;
  targetVersion: string;
  channel: string;
  catalogDigest: string;
  installedVersion?: string;
  runningVersion?: string;
  pausedPlugins?: string[];
  failureCode?: string;
  failureReason?: string;
  nextCommand?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface PlatformUpdatesStatus {
  currentVersion: string;
  currentSdkVersion?: string;
  channel: string;
  deploymentMode: PlatformDeploymentMode;
  canSelfUpdate: boolean;
  checkEnabled: boolean;
  checkedAt: string | null;
  lastSuccessfulCheckAt: string | null;
  lastError: { code: string; message: string; hint?: string } | null;
  availableUpdate: PlatformAvailableUpdate | null;
  preflight: PlatformCompatibilityPreflight | null;
  pendingRestart: PlatformUpdatePendingRestart | null;
  activeOperation: PlatformUpdateOperation | null;
}

export interface ApplyPlatformUpdateInput {
  targetVersion: string;
  channel: string;
  catalogDigest: string;
  idempotencyKey?: string;
  pauseIncompatiblePlugins?: string[];
}

export interface ApplyPlatformUpdateResult {
  operationId: string;
  phase: string;
  targetVersion: string;
  installedVersion: string;
  runningVersion: string;
  deduplicated?: boolean;
}

export interface FreshGatewayHealth {
  status: string;
  platformVersion?: string;
  bootId?: string;
  activeConfigRevision?: string;
}

export type PlatformMcpScope = 'platform' | 'project' | 'user';

export interface PlatformMcpCatalogFeedConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface PlatformMcpPolicy {
  allowUserMcpServers?: boolean;
  allowSharedOAuthGrants?: boolean;
  allowedRemoteDomains?: string[];
  allowedCatalogSources?: string[];
  catalogFeeds?: PlatformMcpCatalogFeedConfig[];
}

export interface PlatformMcpServerAuthConfig {
  type: 'none' | 'envRef' | 'oauth';
  credentialMode?: 'per-user' | 'shared-optional';
  scopes?: string[];
  authorizationServer?: string;
  clientId?: string;
  clientMetadataUrl?: string;
  resource?: string;
}

export interface PlatformMcpOAuthGrantStatus {
  serverId: string;
  scope: PlatformMcpScope;
  projectId?: string;
  grantKind: 'per-user' | 'service-account';
  issuer: string;
  resource: string;
  connected: true;
  connectedAt: string;
  expiresAt?: number;
  hasRefreshToken: boolean;
  scopeText?: string;
}

export interface PlatformMcpCatalogEntry {
  id: string;
  name: string;
  publisher: string;
  description: string;
  category: string;
  transport: 'http' | 'sse';
  url: string;
  auth: PlatformMcpServerAuthConfig;
  tags: string[];
  docsUrl?: string;
  verified: boolean;
  sourceId: string;
  sourceLabel: string;
}

export interface PlatformMcpCatalogSnapshot {
  entries: PlatformMcpCatalogEntry[];
  sources: Array<{ id: string; label: string; enabled: boolean; error?: string }>;
  errors: Array<{ sourceId: string; sourceLabel: string; message: string }>;
}

export interface PlatformMcpJsonImportIssue {
  serverId?: string;
  field?: string;
  code: string;
  message: string;
}

export interface PlatformMcpJsonImportPreview {
  format: 'mcpServers' | 'servers' | null;
  entries: PlatformMcpServerConfig[];
  issues: PlatformMcpJsonImportIssue[];
}

export interface PlatformMcpJsonImportResult {
  scope: PlatformMcpScope;
  projectId?: string;
  format: 'mcpServers' | 'servers' | null;
  imported: PlatformMcpServerConfig[];
  issues: PlatformMcpJsonImportIssue[];
}

export interface PlatformMcpProposal {
  proposalId: string;
  scope: 'platform' | 'project';
  projectId?: string;
  tenantId: string;
  requestedByActorId: string;
  operation: 'add' | 'update' | 'remove';
  serverId: string;
  config?: PlatformMcpServerConfig;
  reason?: string;
  sessionId?: string;
  activityId?: string;
  interactionId?: string;
  status: 'pending' | 'approved' | 'declined';
  applied: boolean;
  createdAt: string;
  resolvedAt?: string;
  resolvedByActorId?: string;
  receiptId?: string;
}

export interface PlatformMcpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  envRefs?: Record<string, string>;
  headerRefs?: Record<string, string>;
  auth?: PlatformMcpServerAuthConfig;
  catalogId?: string;
  description?: string;
  enabled: boolean;
  allowedTools: string[];
}

export type PlatformEffectiveMcpServerConfig = PlatformMcpServerConfig & {
  source: PlatformMcpScope;
};

export interface PlatformBuiltinMcpEndpoint {
  id: 'kb-labs';
  name: 'KB Labs';
  transport: 'http';
  url: string;
}

export interface PlatformMcpServersSnapshot {
  scope: PlatformMcpScope;
  projectId?: string;
  servers: PlatformMcpServerConfig[];
  inheritedPlatformServers: PlatformMcpServerConfig[];
  sharedServerIds?: string[];
  effectiveServers?: PlatformEffectiveMcpServerConfig[];
  oauthStatus?: Record<string, { personal?: PlatformMcpOAuthGrantStatus; shared?: PlatformMcpOAuthGrantStatus }>;
  mcpPolicy?: PlatformMcpPolicy;
  builtin?: PlatformBuiltinMcpEndpoint;
  securedMode: boolean;
  mcpAuthRequired: boolean;
  canMintTokens: boolean;
}

export interface PlatformMcpDiscoveryTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  definitionTokens: number;
}

export interface PlatformMcpDiscovery {
  serverId: string;
  tools: PlatformMcpDiscoveryTool[];
  definitionTokens: number;
}

export interface SavePlatformMcpServerInput {
  scope: PlatformMcpScope;
  projectId?: string | null;
  config: PlatformMcpServerConfig;
}

export interface SavePlatformMcpServerResult {
  scope: PlatformMcpScope;
  projectId?: string;
  server: PlatformMcpServerConfig;
}

export interface RemovePlatformMcpServerInput {
  scope: PlatformMcpScope;
  projectId?: string | null;
  id: string;
}

export interface RemovePlatformMcpServerResult {
  scope: PlatformMcpScope;
  projectId?: string;
  id: string;
  removed: boolean;
}

export interface TestPlatformMcpServerInput {
  scope: PlatformMcpScope;
  projectId?: string | null;
  config?: PlatformMcpServerConfig;
  id?: string;
}

export interface TestPlatformMcpServerResult {
  discovery: PlatformMcpDiscovery;
}

/**
 * Platform configuration data source
 */
export interface PlatformDataSource {
  /**
   * Get platform configuration (adapters, options, execution mode, capabilities, pendingRestart)
   */
  getConfig(): Promise<PlatformConfigWithMeta>;
  getAdapters?(): Promise<PlatformAdaptersSnapshot>;
  patchAdapter?(input: PatchPlatformAdapterInput): Promise<PatchPlatformAdapterResult>;
  discardStagedAdapters?(): Promise<{ revision: string; pendingRestart: PlatformPendingRestart }>;
  restartHost?(input?: { interrupt?: boolean; targetVersion?: string; operationId?: string }): Promise<TriggerHostRestartResult>;
  getRestartOperation?(operationId: string): Promise<PlatformRestartOperation>;
  getUpdates?(): Promise<PlatformUpdatesStatus>;
  checkUpdates?(): Promise<PlatformUpdatesStatus>;
  applyUpdate?(input: ApplyPlatformUpdateInput): Promise<ApplyPlatformUpdateResult>;
  getUpdateOperation?(operationId: string): Promise<PlatformUpdateOperation>;
  probeFreshHealth?(): Promise<FreshGatewayHealth>;
  getMcpServers?(scope: PlatformMcpScope, projectId?: string | null): Promise<PlatformMcpServersSnapshot>;
  saveMcpServer?(input: SavePlatformMcpServerInput): Promise<SavePlatformMcpServerResult>;
  removeMcpServer?(input: RemovePlatformMcpServerInput): Promise<RemovePlatformMcpServerResult>;
  testMcpServer?(input: TestPlatformMcpServerInput): Promise<TestPlatformMcpServerResult>;
  updateMcpPolicy?(input: PlatformMcpPolicy): Promise<{ mcpPolicy: PlatformMcpPolicy }>;
  listMcpProposals?(scope: 'platform' | 'project', projectId?: string | null): Promise<{ proposals: PlatformMcpProposal[] }>;
  createMcpProposal?(input: {
    scope: 'platform' | 'project';
    projectId?: string | null;
    operation: 'add' | 'update' | 'remove';
    serverId: string;
    config?: PlatformMcpServerConfig;
    reason?: string;
  }): Promise<{ proposal: PlatformMcpProposal }>;
  approveMcpProposal?(input: { id: string; scope: 'platform' | 'project'; projectId?: string | null }): Promise<{ proposal: PlatformMcpProposal }>;
  declineMcpProposal?(input: { id: string; scope: 'platform' | 'project'; projectId?: string | null }): Promise<{ proposal: PlatformMcpProposal }>;
  getMcpCatalog?(query?: string): Promise<PlatformMcpCatalogSnapshot>;
  previewMcpJsonImport?(input: { scope: PlatformMcpScope; projectId?: string | null; json: string }): Promise<PlatformMcpJsonImportPreview>;
  importMcpJson?(input: { scope: PlatformMcpScope; projectId?: string | null; json: string }): Promise<PlatformMcpJsonImportResult>;
  startMcpOAuth?(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    serverId: string;
    grantKind?: 'per-user' | 'service-account';
    returnPath?: string;
  }): Promise<{ authorizationUrl: string }>;
  disconnectMcpOAuth?(input: {
    scope: PlatformMcpScope;
    projectId?: string | null;
    serverId: string;
    grantKind?: 'per-user' | 'service-account';
  }): Promise<{ serverId: string; grantKind: 'per-user' | 'service-account'; scope: PlatformMcpScope; removed: boolean }>;
  getExternalMcpClients?(projectId: string, tokenMode?: ExternalMcpTokenMode): Promise<ExternalMcpClientsSnapshot>;
  installExternalMcpClient?(input: {
    projectId: string;
    client: ManagedExternalMcpClient;
    tokenMode?: ExternalMcpTokenMode;
  }): Promise<ExternalMcpClientInstallResult>;
  removeExternalMcpClient?(input: {
    projectId: string;
    client: ManagedExternalMcpClient;
    tokenMode?: ExternalMcpTokenMode;
  }): Promise<ExternalMcpClientRemoveResult>;
}

export type ManagedExternalMcpClient = 'claude' | 'codex' | 'gemini' | 'agy';

export type ExternalMcpTokenMode = 'shared' | 'isolated';

export type ExternalMcpClientConnectionStatus =
  | 'not_installed'
  | 'not_configured'
  | 'configured_drift'
  | 'configured_needs_token'
  | 'configured';

export interface ExternalMcpClientStatusItem {
  client: ManagedExternalMcpClient;
  label: string;
  installed: boolean;
  status: ExternalMcpClientConnectionStatus;
  slotName: string;
  matchedSlot: string | null;
  envVarName: string;
  configuredEnvVar: string | null;
  tokenEnvPresent: boolean;
  configPathHint: string;
  configuredUrl: string | null;
  installCommandPreview: string;
  removeCommandPreview: string;
  configWarning?: string;
}

export interface ExternalMcpClientsSnapshot {
  projectId: string;
  projectName: string;
  builtinUrl: string;
  tokenMode: ExternalMcpTokenMode;
  authRequired: boolean;
  clients: ExternalMcpClientStatusItem[];
}

export interface ExternalMcpClientInstallResult {
  projectId: string;
  tokenMode: ExternalMcpTokenMode;
  client: ExternalMcpClientStatusItem;
}

export interface ExternalMcpClientRemoveResult {
  projectId: string;
  tokenMode: ExternalMcpTokenMode;
  removed: boolean;
  client: ExternalMcpClientStatusItem;
}
