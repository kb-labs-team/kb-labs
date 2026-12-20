export const OPS_BASE_PATH = '/v1/plugins/ops' as const;

export const OPS_ROUTES = {
  overview: '/overview',
  containers: '/containers',
  containerLogs: '/containers/:name/logs',
  backups: '/backups',
  endpoints: '/endpoints',
  history: '/history',
  attention: '/attention',
  collect: '/collect',
} as const;
