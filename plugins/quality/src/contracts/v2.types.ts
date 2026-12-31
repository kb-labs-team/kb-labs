/**
 * Studio REST & Agent CLI/MCP response contracts for @kb-labs/quality v2
 */

import type {
  CodebaseClassification,
  FileRole,
  ModularityBudgets,
  QualityPolicy,
  QualityRuntimeSettings,
  QualityWindow,
  StandardDomain,
} from './policy.js';

export type ProviderId = 'builtin' | 'devkit' | 'knip' | 'diff-guard' | 'external-ratchet';

export type ProviderStatus = 'ready' | 'not-scanned' | 'unavailable' | 'error';

export interface ProviderHealthSummary {
  id: ProviderId;
  displayName: string;
  available: boolean;
  status: ProviderStatus;
  reason?: string;
  activeCheckCount: number;
  lastCheckedAt?: string;
  scannedSha?: string;
}

export interface ScanContextMeta {
  scannedAt: string;
  isGitRepo: boolean;
  isShallowRepo: boolean;
  headSha?: string;
  branch?: string;
  window: QualityWindow;
  availableCommitsInWindow: number;
  skippedProtectedFiles: number;
  truncatedFileScan?: boolean;
}

export interface HotspotHistoryPoint {
  timestamp: string;
  label: string;
  codeLines: number;
}

export interface HotspotFileEntry {
  path: string;
  role: 'prod' | 'test';
  language: string;
  zoneId: string;
  zoneLabel: string;
  packageName?: string;
  codeLines: number;
  commentLines: number;
  blankLines: number;
  budgetWarn: number;
  budgetError: number;
  budgetStatus: 'within' | 'warn' | 'error' | 'under-ceiling';
  commits: number;
  fixCommits: number;
  linesAdded: number;
  linesDeleted: number;
  netDelta: number;
  maxIndent: number;
  p95Indent: number;
  deepLinesCount: number;
  pressureScore: number;
  trend: 'rising' | 'stabilizing' | 'steady';
  reasons: string[];
  history?: HotspotHistoryPoint[];
  agentBrief: string;
}

export interface DebtCeilingSummary {
  standardId: string;
  title: string;
  domain: StandardDomain;
  provider: ProviderId;
  currentCount: number;
  ceilingCount: number;
  initialCount: number;
  status: 'zero-reached' | 'burning-down' | 'at-ceiling' | 'breached';
}

export interface QualityTrendPoint {
  commitSha: string;
  timestamp: string;
  label: string;
  prodLines: number;
  testLines: number;
  filesOverBudget: number;
  debtRemaining: number | null;
  violationsTotal: number | null;
}

export interface ZoneAnatomyEntry {
  id: string;
  label: string;
  prodLines: number;
  testLines: number;
  packageCount: number;
  deltaLines: number | null;
}

export interface LanguageAnatomyEntry {
  language: string;
  prodLines: number;
  testLines: number;
  otherLines: number;
  fileCount: number;
  deltaLines: number | null;
}

export interface OverviewVerdict {
  tone: 'healthy' | 'warning' | 'error';
  activeStandardsTotal: number;
  standardsMet: number;
  standardsBreached: number;
  standardsUnderCeiling: number;
  unavailableProviders: number;
}

export interface OverviewMetrics {
  prodLines: number;
  prodLinesDelta: number | null;
  testLines: number;
  testLinesDelta: number | null;
  docsLines: number;
  configLines: number;
  totalFiles: number;
  prodFiles: number;
  testFiles: number;
  testToProdRatio: number;
  testToProdRatioDelta: number | null;
  filesOverBudget: number;
  filesOverBudgetWarn: number;
  filesOverBudgetError: number;
  filesOverBudgetDelta: number | null;
  debtRemaining: number;
  debtInitialTotal: number;
  debtBurnedPercent: number | null;
  activeCeilingsCount: number;
}

export interface OverviewResponse {
  meta: ScanContextMeta;
  providers: ProviderHealthSummary[];
  verdict: OverviewVerdict;
  metrics: OverviewMetrics;
  trends: QualityTrendPoint[];
  anatomyByZone: ZoneAnatomyEntry[];
  anatomyByLanguage: LanguageAnatomyEntry[];
  topHotspots: HotspotFileEntry[];
  allHotspotsWithinBudget: boolean;
  totalAttentionHotspots: number;
  topCeilings: DebtCeilingSummary[];
}

export interface ZoneOutboundEdge {
  targetZoneId: string;
  targetLabel: string;
  importCount: number;
  legality: 'allowed' | 'breached' | 'under-ceiling';
  violationCount: number;
  ceilingCount: number;
}

export interface ArchitectureZoneNode {
  id: string;
  label: string;
  layer: number;
  packageCount: number;
  packages: string[];
  prodLines: number;
  testLines: number;
  isolateSiblings: boolean;
  forbidNodeBuiltins: boolean;
  allowedTargets: string[];
  forbiddenTargets: string[];
  outboundEdges: ZoneOutboundEdge[];
  siblingBreachCount: number;
  siblingCeilingCount: number;
}

export interface ArchitectureViolationItem {
  id: string;
  kind: 'zone-boundary' | 'sibling-isolation' | 'runtime-boundary' | 'circular-dependency';
  standardId: string;
  fromZoneId: string;
  fromZoneLabel: string;
  toZoneId: string;
  toZoneLabel: string;
  fromPackage?: string;
  toPackage?: string;
  file: string;
  line?: number;
  specifier: string;
  status: 'breached' | 'under-ceiling';
  message: string;
  hint: string;
}

export interface ArchitectureCycleEntry {
  packages: string[];
  status: 'breached' | 'under-ceiling';
}

export interface ArchitectureResponse {
  meta: ScanContextMeta;
  source: 'devkit' | 'policy-zones' | 'inferred-dirs';
  configured: boolean;
  zones: ArchitectureZoneNode[];
  breaches: ArchitectureViolationItem[];
  cycles: ArchitectureCycleEntry[];
}

export type HotspotFilterKind = 'all' | 'overheating' | 'over-budget' | 'fastest-growing';

export interface HotspotsResponse {
  meta: ScanContextMeta;
  zones: Array<{ id: string; label: string }>;
  items: HotspotFileEntry[];
  totalCount: number;
}

export interface StandardViolationItem {
  key: string;
  kind: 'file' | 'export' | 'dependency' | 'package';
  path: string;
  line?: number;
  symbol?: string;
  dependency?: string;
  workspace?: string;
  underCeiling: boolean;
  message: string;
  hint?: string;
}

export interface QualityStandardEntry {
  id: string;
  domain: StandardDomain;
  title: string;
  rationale: string;
  provider: ProviderId;
  enforcement: 'strict' | 'ceiling' | 'diff-only' | 'unavailable';
  status: 'met' | 'under-ceiling' | 'breached' | 'diff-only' | 'not-scanned' | 'unavailable' | 'error';
  currentCount: number;
  ceilingCount: number | null;
  initialCount: number | null;
  newBreachCount: number;
  canFreeze: boolean;
  canTighten: boolean;
  canLockStrict: boolean;
  lastCheckedAt?: string;
  scannedSha?: string;
  errorMessage?: string;
  violations: StandardViolationItem[];
  agentBrief: string;
}

export interface StandardsResponse {
  meta: ScanContextMeta;
  providers: ProviderHealthSummary[];
  standards: QualityStandardEntry[];
}

export type AuditDetectorId =
  | 'dead-checks'
  | 'uncovered-surface'
  | 'zone-drift'
  | 'ci-semantics';

export type AuditSeverity = 'error' | 'warning' | 'info';

export interface AuditFinding {
  id: string;
  detector: AuditDetectorId;
  severity: AuditSeverity;
  target: string;
  file?: string;
  line?: number;
  message: string;
  fix?: string;
  fingerprint: string;
  baselined: boolean;
}

export interface AuditDetectorSummary {
  id: AuditDetectorId;
  status: 'clean' | 'warning' | 'error';
  errors: number;
  warnings: number;
  info: number;
  baselined: number;
  findings: AuditFinding[];
}

export interface AuditSummary {
  total: number;
  errors: number;
  warnings: number;
  info: number;
  baselined: number;
  staleBaseline: number;
  detectorsTotal: number;
  detectorsClean: number;
  byDetector: Record<AuditDetectorId, number>;
}

export interface AuditResponse {
  status: 'ready' | 'unavailable' | 'error';
  available: boolean;
  reason?: string;
  checkedAt: string;
  scannedSha?: string;
  cached: boolean;
  ok: boolean;
  strict: boolean;
  baselinePath?: string;
  detectors: AuditDetectorSummary[];
  findings: AuditFinding[];
  staleBaselineEntries: string[];
  summary: AuditSummary;
}

export interface TrackBHistoryEntry {
  id?: string;
  branch: string;
  commitSha: string;
  timestamp: string;
  prodLines: number;
  testLines: number;
  filesOverBudget: number;
  debtRemaining: number;
  violationsTotal: number;
  standardsBreached: number;
}

export interface HistoryResponse {
  branch?: string;
  entries: TrackBHistoryEntry[];
}

export interface ProviderRefreshRequest {
  provider: 'devkit' | 'knip' | 'all';
}

export interface ProviderRefreshResponse {
  ok: boolean;
  refreshedAt: string;
  providers: ProviderHealthSummary[];
}

export interface SettingsResponse {
  meta: ScanContextMeta;
  policy: QualityPolicy;
  runtimeSettings: QualityRuntimeSettings;
  providers: ProviderHealthSummary[];
  hasCustomConfig: boolean;
  configSection: string;
}

export interface SettingsPreviewRequest {
  budgets: ModularityBudgets;
  classification?: CodebaseClassification;
}

export interface SettingsPreviewTransition {
  kind: 'none' | 'offer-freeze' | 'offer-tighten' | 'offer-lock-strict';
  recommendedCeiling: number;
  deltaFiles: number;
}

export interface SettingsPreviewResponse {
  totalProdFiles: number;
  totalTestFiles: number;
  prodWarnCount: number;
  prodErrorCount: number;
  testWarnCount: number;
  testErrorCount: number;
  currentProdErrorCount: number;
  existingProdCeiling: number | null;
  transition: SettingsPreviewTransition;
}

export interface UpdateSettingsRequest {
  policy: QualityPolicy;
  applyCeilingTransition?: 'freeze' | 'tighten' | 'lock-strict' | 'none';
  /**
   * When false, clears any in-database settings override. Defaults to true so running
   * project-runtime workers immediately reflect Host `kb.config.jsonc` updates without restart.
   */
  persistOverride?: boolean;
  /**
   * When false, skips reconciling unrelated `policy.ratchets` entries and only applies
   * `applyCeilingTransition` (used by Studio SettingsView). Defaults to true.
   */
  reconcileRatchets?: boolean;
}

export interface UpdateSettingsResponse {
  ok: boolean;
  policy: QualityPolicy;
  configSection: string;
}

export interface RatchetMutationRequest {
  action: 'freeze' | 'tighten' | 'lock-strict';
  standardId: string;
  reason?: string;
}

export interface RatchetMutationResponse {
  ok: boolean;
  standardId: string;
  previousCeiling: number | null;
  newCeiling: number | null;
  configSection: string;
}

export type QualityActivityDecisionChoice = 'approve-freeze' | 'reject-decompose';

export interface QualityExceptionRequestRecord {
  id: string;
  interactionId: string;
  activityId: string;
  activityVersion: number;
  standardId: string;
  standardTitle: string;
  standardRefId: string;
  reason: string;
  proposedCeiling: number;
  proposedEntries: Record<string, number>;
  thresholdSnapshot?: number;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface CreateRatchetExceptionRequest {
  standardId: string;
  reason: string;
}

export interface CreateRatchetExceptionResponse {
  ok: boolean;
  requestId: string;
  interactionId: string;
  activityId: string;
  standardId: string;
  standardRefId: string;
  proposedCeiling: number;
  status: 'pending';
}

export interface SyncRatchetExceptionsRequest {
  interactionId?: string;
}

export interface SyncedRatchetExceptionOutcome {
  interactionId: string;
  activityId: string;
  standardId: string;
  decision: QualityActivityDecisionChoice;
  appliedCeiling: number | null;
}

export interface SyncRatchetExceptionsResponse {
  ok: boolean;
  processedCount: number;
  approvedCount: number;
  rejectedCount: number;
  pendingCount: number;
  outcomes: SyncedRatchetExceptionOutcome[];
}

export interface QualityStandardReferenceResponse {
  id: string;
  standardId: string;
  title: string;
  domain: StandardDomain;
  status: QualityStandardEntry['status'];
  currentCount: number;
  ceilingCount: number | null;
}

export interface BriefTargetInfo {
  path: string;
  exists: boolean;
  role: FileRole;
  language: string;
  zoneId: string;
  zoneLabel: string;
  packageName?: string;
  codeLines: number;
  budgetWarn: number;
  budgetError: number;
  remainingToWarn: number;
  remainingToError: number;
  maxIndent: number;
  commits30d: number;
  netDelta30d: number;
  isHotspot: boolean;
  underCeiling: boolean;
  directive: string;
  allowedImports: string[];
  forbiddenImports: string[];
  isolateSiblings: boolean;
  forbidNodeBuiltins: boolean;
  activeConventions: Array<{ id: string; title: string; hint: string }>;
}

export interface BriefShowResponse {
  generatedAt: string;
  configSection: string;
  targets: BriefTargetInfo[];
}

export interface QualityDiffDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  path: string;
  line?: number;
  message: string;
  hint: string;
}

export interface QualityDiffResponse {
  passed: boolean;
  baseRef: string;
  mergeBaseSha?: string;
  stagedOnly: boolean;
  changedFilesChecked: number;
  affectedPackages: string[];
  breaches: QualityDiffDiagnostic[];
  warnings: QualityDiffDiagnostic[];
  burnedDown: Array<{ standardId: string; path: string; delta: number }>;
}

export interface QualityDebtItem {
  rank: number;
  category: 'hotspot' | 'ceiling' | 'dead-code';
  standardId?: string;
  path: string;
  zoneId?: string;
  summary: string;
  currentCountOrLines: number;
  targetCountOrLines: number;
  hint: string;
}

export interface QualityDebtListResponse {
  kind: 'all' | 'hotspots' | 'ratchets' | 'dead-code';
  totalCount: number;
  items: QualityDebtItem[];
}
