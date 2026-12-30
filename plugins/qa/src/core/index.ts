// Pure-Node case catalog, claim scanner, inventory, and coverage
export { parseQACatalog } from './cases/catalog.js';
export type { QACatalogDiagnostic, QACatalogResult } from './cases/catalog.js';
export { isQuarantinedClaimSource, resolveClaimTrust, scanQACaseClaims } from './cases/claims.js';
export { RELEASE_CASE_CLAIM_BASELINE, validateReleaseCaseClaims } from './cases/release-claim-baseline.js';
export { computeQACaseCoverage, computeQACaseEvidenceCoverage } from './cases/coverage.js';
export { buildQACaseEvidenceInventory } from './cases/inventory.js';

// Effective QA config & digests
export { resolveEffectiveQAConfig, sha256Hex, stripJsonComments } from './config/resolve-config.js';

// Product modules & surface discovery
export { classifyCaseCategory, resolveModuleForArea, resolveModuleForPath } from './modules/module-map.js';
export { discoverProductSurfaces } from './surfaces/discover-surfaces.js';

// Protection & verification evaluator
export {
  buildProtectedObligations,
  computeCaseChangeDigest,
  evaluateQAVerification,
  loadCatalogFromGitRef,
  loadReleaseBaselineEntriesFromRoot,
  materializeGitRevisionForQA,
  normalizeRepoRelativeSource,
} from './protection/protection-evaluator.js';
export type { MaterializedQARevision } from './protection/protection-evaluator.js';

// Proposals & browser-session approval authority
export {
  QAProductError,
  assertBrowserDecisionOperator,
  createQAProposal,
  decideQAProposal,
  getQAProposalById,
  listAcceptedApprovalReceipts,
  listQAProposals,
  resolveScopeContext,
} from './proposals/proposal-store.js';

// Runs, CI evidence & E2E flaky history
export {
  GithubActionsProvider,
  analyzeCiReliability,
  buildCiSloSummary,
  getLatestCiSloSummary,
  ingestCiSloSnapshot,
  loadCiDossiers,
} from './ci/index.js';
export type { CiProvider } from './ci/index.js';
export {
  FlakySnapshotStore,
  analyzeFlakyCases,
  buildCaseTimeline,
  captureGit,
  caseKeyOf,
} from './flaky/flaky-store.js';
export { aggregateQARuns } from './runs/runs-aggregator.js';
export type { QARunDocument } from './runs/runs-aggregator.js';

// Versioned QA index & query projections
export {
  buildQAAgentBrief,
  buildQACaseDetail,
  buildQAOverviewResponse,
  getOrBuildQAIndexSnapshot,
  queryQACasesList,
  queryQAUnmappedSurfaces,
} from './index-store/qa-index-store.js';
export type { QAIndexSnapshot } from './index-store/qa-index-store.js';
