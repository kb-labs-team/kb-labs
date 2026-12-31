export const QA_BASE_PATH = '/v1/plugins/qa' as const;

export const QA_ROUTES = {
  OVERVIEW: '/overview',
  CASES: '/cases',
  CASE_DETAIL: '/cases/:caseId',
  RUNS: '/runs',
  PROPOSALS: '/proposals',
  PROPOSAL_DETAIL: '/proposals/:proposalId',
  PROPOSAL_DECIDE: '/proposals/:proposalId/decide',
  ATTENTION: '/attention',
  CI_OVERVIEW: '/ci/overview',
} as const;

export type QARoute = typeof QA_ROUTES[keyof typeof QA_ROUTES];
