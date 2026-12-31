/**
 * @kb-labs/quality/contracts
 *
 * Authoritative v2 contracts for @kb-labs/quality (Studio UI, REST API, CLI/MCP, and Core Engine).
 */

export {
  QUALITY_POLICY_SCHEMA,
  QUALITY_CONFIG_SECTION,
  QUALITY_HISTORY_COLLECTION,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_RATCHETS_COLLECTION,
  QUALITY_SETTINGS_COLLECTION,
  QUALITY_HISTORY_MAX_ENTRIES,
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_ACTIVITY_CHOICES,
  QUALITY_CACHE_PREFIX,
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_ERROR_CODES,
  QUALITY_RBAC_PERMISSIONS,
  QUALITY_SCAN_LIMITS,
} from './constants.js';

export {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  QUALITY_FULL_ROUTES,
} from './routes.js';
export type { QualityRoute } from './routes.js';

export {
  DEFAULT_QUALITY_POLICY,
  DEFAULT_QUALITY_RUNTIME_SETTINGS,
  DEFAULT_QUALITY_PLUGIN_SETTINGS,
  encodeStandardRefId,
  matchesStandardRefId,
} from './policy.js';
export type {
  QualityWindow,
  FileRole,
  StandardDomain,
  LineBudgetThreshold,
  ModularityBudgets,
  CodebaseClassification,
  ZonePolicyRule,
  DiffGuardRule,
  ScopedRatchetRecord,
  ExternalRatchetAdapterKind,
  ExternalRatchetBridge,
  AgentGuardrailsPolicy,
  QualityPolicy,
  QualityRuntimeSettings,
} from './policy.js';

export type {
  ProviderId,
  ProviderStatus,
  ProviderHealthSummary,
  ScanContextMeta,
  HotspotHistoryPoint,
  HotspotFileEntry,
  DebtCeilingSummary,
  QualityTrendPoint,
  ZoneAnatomyEntry,
  LanguageAnatomyEntry,
  OverviewVerdict,
  OverviewMetrics,
  OverviewResponse,
  ZoneOutboundEdge,
  ArchitectureZoneNode,
  ArchitectureViolationItem,
  ArchitectureCycleEntry,
  ArchitectureResponse,
  HotspotFilterKind,
  HotspotsResponse,
  StandardViolationItem,
  QualityStandardEntry,
  StandardsResponse,
  AuditDetectorId,
  AuditSeverity,
  AuditFinding,
  AuditDetectorSummary,
  AuditSummary,
  AuditResponse,
  TrackBHistoryEntry,
  HistoryResponse,
  ProviderRefreshRequest,
  ProviderRefreshResponse,
  SettingsResponse,
  SettingsPreviewRequest,
  SettingsPreviewTransition,
  SettingsPreviewResponse,
  UpdateSettingsRequest,
  UpdateSettingsResponse,
  RatchetMutationRequest,
  RatchetMutationResponse,
  QualityActivityDecisionChoice,
  QualityExceptionRequestRecord,
  CreateRatchetExceptionRequest,
  CreateRatchetExceptionResponse,
  SyncRatchetExceptionsRequest,
  SyncedRatchetExceptionOutcome,
  SyncRatchetExceptionsResponse,
  QualityStandardReferenceResponse,
  BriefTargetInfo,
  BriefShowResponse,
  QualityDiffDiagnostic,
  QualityDiffResponse,
  QualityDebtItem,
  QualityDebtListResponse,
} from './v2.types.js';

export { pluginContractsManifest } from './contract.js';
export type {
  PluginArtifactIds,
  PluginCommandIds,
  PluginWorkflowIds,
  PluginRouteIds,
} from './contract.js';
export { contractsVersion, contractsSchemaId } from './version.js';
export type { PluginContracts } from './types.js';
