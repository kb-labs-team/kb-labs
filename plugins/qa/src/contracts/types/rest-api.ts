import type {
  QACaseClaimKind,
  QACaseExecutionModel,
  QACaseMode,
  QACasePriority,
  QACaseScope,
  QACaseStatus,
  QACaseSurface,
} from './cases.js';
import type { QAAttentionMode, QACatalogDefaultScope, QAReleaseProfileConfig } from './config.js';
import type { FlakyOverviewEntry } from './flaky.js';
import type { QAApprovalReceipt, QAProposal, QAProposalOption, QAProposalTrigger } from './proposals.types.js';
import type {
  QACaseCategory,
  QAClaimTrust,
  QADiscoveredSurface,
  QAModuleSummary,
  QASurfaceKind,
  QAVerificationStatus,
} from './surfaces.types.js';

export type QAReadinessVerdict = 'ready' | 'blocked' | 'empty' | 'incomplete';
export type QAIndexCompleteness = 'complete' | 'incomplete';
export type QARunComparisonState = 'empty' | 'insufficientHistory' | 'compared';

export interface QAOverviewCounts {
  totalCases: number;
  inReleaseCases: number;
  verifiedReleaseCases: number;
  releaseBlockerCases: number;
  unverifiedAllCases: number;
  verifiedAllCases: number;
  outsideReleaseCases: number;
  releaseDebtCases: number;
  backlogCases: number;
  internalCases: number;
  unclassifiedCases: number;
  archivedCases: number;
  totalSteps: number;
  releaseObligations: number;
  verifiedObligations: number;
  unmappedSurfaces: number;
  quarantinedClaims: number;
  pendingProposals: number;
}

export interface QAPendingProposalPreview {
  id: string;
  caseId?: string;
  surfaceId?: string;
  module: string;
  title: string;
  trigger: QAProposalTrigger;
  recommendedLabel: string;
  createdAt: string;
}

export interface QAOverviewResponse {
  schema: 'kb.qa-overview/v2';
  generatedAt: string;
  sourceRevision: string | null;
  policyDigest: string;
  catalogDigest: string;
  completeness: QAIndexCompleteness;
  verdict: QAReadinessVerdict;
  defaultScope: QACatalogDefaultScope;
  attentionMode: QAAttentionMode;
  failOnSkipped: true;
  profiles: Record<string, QAReleaseProfileConfig>;
  counts: QAOverviewCounts;
  diagnostics: Array<{ file: string; line: number; message: string }>;
  pendingReviews: QAPendingProposalPreview[];
  modules: QAModuleSummary[];
}

export interface QACaseListItem {
  id: string;
  title: string;
  module: string;
  area: string;
  priority: QACasePriority;
  status: QACaseStatus;
  release: boolean;
  scope?: QACaseScope;
  category: QACaseCategory;
  modes: QACaseMode[];
  surfaces: QACaseSurface[];
  covers: string[];
  file: string;
  stepCount: number;
  localSummary: { required: number; verified: number; applicable: boolean };
  securedSummary: { required: number; verified: number; applicable: boolean };
  verification: QAVerificationStatus;
  blockerReason?: string;
}

export interface QACasesListResponse {
  schema: 'kb.qa-cases-list/v2';
  completeness: QAIndexCompleteness;
  total: number;
  offset: number;
  limit: number;
  sliceCounts: {
    all: number;
    blockers: number;
    outsideRelease: number;
    unmapped: number;
  };
  modules: Array<{ id: string; label: string; count: number }>;
  items: QACaseListItem[];
}

export interface QAUnmappedListResponse {
  schema: 'kb.qa-unmapped-list/v2';
  completeness: QAIndexCompleteness;
  total: number;
  offset: number;
  limit: number;
  kinds: Array<{ kind: QASurfaceKind; count: number }>;
  modules: Array<{ id: string; label: string; count: number }>;
  items: QADiscoveredSurface[];
}

export interface QACaseStepEvidenceRow {
  id: string;
  line: number;
  action: string;
  expected: string;
  executionModels: QACaseExecutionModel[];
  claims: Array<{
    kind: QACaseClaimKind;
    source: string;
    line: number;
    testName?: string;
    trust: QAClaimTrust;
  }>;
  profileResults: Record<string, 'verified' | 'failed' | 'skipped' | 'no-run' | 'not-required'>;
  verification: QAVerificationStatus;
  reason?: string;
}

export interface QACaseDetailResponse {
  schema: 'kb.qa-case-detail/v2';
  case: QACaseListItem & {
    persona: string;
    supersededBy?: string;
    steps: QACaseStepEvidenceRow[];
    agentBrief: string;
  };
}

export interface QARunSummaryItem {
  runId: string;
  runner: 'kb-journey' | 'playwright' | 'vitest' | 'go-test' | 'ci-dossier';
  profileId: string;
  mode: QACaseMode;
  commitSha: string | null;
  branch: string | null;
  verifiedCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number | null;
  finishedAt: string | null;
  status: 'passed' | 'failed' | 'skipped';
  artifactPath?: string;
  failures: QARunFailureItem[];
}

export interface QARunFailureItem {
  id: string;
  runId: string;
  caseId?: string;
  stepId?: string;
  title: string;
  specPath: string;
  profileId: string;
  reason: 'failed' | 'skipped' | 'non-zero-exit' | 'blocked';
  excerpt?: string;
  artifactPath?: string;
  lastSeenAt: string | null;
}

export interface QARunsResponse {
  schema: 'kb.qa-runs/v2';
  comparisonState: QARunComparisonState;
  comparedAt: string | null;
  previousComparedAt: string | null;
  hasRegressions: boolean;
  recent: QARunSummaryItem[];
  failuresAndSkipped: QARunFailureItem[];
  flaky: Array<FlakyOverviewEntry & { failuresInWindow: number; windowSize: number; lastSeenAt: string | null }>;
}

export interface QAProposalsResponse {
  schema: 'kb.qa-proposals/v1';
  pendingCount: number;
  decidedCount: number;
  items: QAProposal[];
}

export interface QAProposalDetailResponse {
  schema: 'kb.qa-proposal-detail/v1';
  proposal: QAProposal;
}

export interface QACreateProposalInput {
  caseId?: string;
  stepId?: string;
  surfaceId?: string;
  title?: string;
  reason: string;
  trigger?: QAProposalTrigger;
  proposedDiff?: string;
  baseSha?: string;
  headSha?: string;
  options?: QAProposalOption[];
}

export interface QADecideProposalInput {
  action: 'accept' | 'defer';
  selectedOption?: string;
  note?: string;
  expectedRevision?: number;
}

export interface QADecideProposalResponse {
  proposal: QAProposal;
  approvalReceipt?: QAApprovalReceipt;
  pendingCount: number;
}

export interface QAAttentionResponse {
  count: number;
  pendingProposals: number;
  failedRuns: number;
  mode: QAAttentionMode;
}

export interface QABriefResponse {
  schema: 'kb.qa-brief/v1';
  policyDigest: string;
  catalogDigest: string;
  completeness: QAIndexCompleteness;
  matchedPaths: string[];
  cases: Array<{
    id: string;
    title: string;
    module: string;
    release: boolean;
    status: QACaseStatus;
    category: QACaseCategory;
    file: string;
    verification: QAVerificationStatus;
    requiredProfiles: string[];
    steps: Array<{
      id: string;
      action: string;
      expected: string;
      claims: Array<{ kind: QACaseClaimKind; source: string; line: number; trust: QAClaimTrust }>;
      verification: QAVerificationStatus;
    }>;
  }>;
  unmappedSurfaces: QADiscoveredSurface[];
  directives: string[];
}

export interface QAProtectedObligation {
  obligationId: string;
  caseId: string;
  stepId: string;
  expectationDigest: string;
  requiredProfiles: string[];
  executionModels: QACaseExecutionModel[];
  trustedClaimOwners: string[];
}

export interface QAVerifyFinding {
  code: string;
  severity: 'error' | 'warning';
  path: string;
  line?: number;
  message: string;
}

export interface QAVerifyReport {
  schema: 'kb.qa-verify/v1';
  ok: boolean;
  errorCode?: string;
  baseSha: string | null;
  headSha: string | null;
  policyDigest: string;
  catalogDigest: string;
  completeness: QAIndexCompleteness;
  protection: {
    monotonicAddition: boolean;
    baseObligations: number;
    currentObligations: number;
    addedObligations: number;
    droppedOrRelaxedObligations: string[];
    approvedByReceipts: string[];
  };
  readiness: {
    ready: boolean;
    requiredProfiles: string[];
    totalObligations: number;
    verifiedObligations: number;
    quarantinedClaims: number;
    unmappedSurfaces: number;
    observedCandidates?: string[];
  };
  findings: QAVerifyFinding[];
}
