export const FINOPS_BASE_PATH = '/v1/plugins/finops';

export const FINOPS_ROUTES = {
  overview: '/overview',
  renewals: '/renewals',
  markPaid: '/renewals/paid',
  ci: '/ci',
  anomalies: '/anomalies',
  attention: '/attention',
  sync: '/sync',
} as const;
