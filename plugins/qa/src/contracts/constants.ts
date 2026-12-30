export const QA_PLUGIN_ID = '@kb-labs/qa' as const;
export const QA_CACHE_PREFIX = 'qa:' as const;
export const QA_DATA_DIR = '.kb/qa' as const;

export const PATHS = {
  SNAPSHOTS_E2E_FLAKY: '.kb/qa/snapshots/e2e-flaky.json',
  CI_EVIDENCE_DIR: '.kb/qa/ci/evidence',
} as const;

export const QA_COLLECTIONS = {
  PROPOSALS: 'qa_proposals',
  RUNS: 'qa_runs',
  FLAKY: 'qa_flaky',
  APPROVALS: 'qa_approvals',
  CI_SLO: 'qa_ci_slo',
} as const;

export const QA_ERROR_CODES = {
  GATE_FAILED: 'QA_GATE_FAILED',
  EVIDENCE_INCOMPLETE: 'QA_EVIDENCE_INCOMPLETE',
  REVIEW_REQUIRED: 'QA_REVIEW_REQUIRED',
  PROPOSAL_NOT_FOUND: 'QA_PROPOSAL_NOT_FOUND',
  PROPOSAL_CONFLICT: 'QA_PROPOSAL_CONFLICT',
  APPROVAL_STALE: 'QA_APPROVAL_STALE',
  POLICY_INVALID: 'QA_POLICY_INVALID',
} as const;

export const QUARANTINED_CLAIM_SOURCES = [
  'tools/kb-journey/suites/installer/p0_core_suite.go',
] as const;

export const HISTORY_MAX_ENTRIES = 100;
export const TRENDS_WINDOW = 20;
