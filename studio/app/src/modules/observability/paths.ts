export const OBSERVABILITY_PATHS = {
  STATE_BROKER: '/observability/state-broker',
  PROMETHEUS: '/observability/prometheus-metrics',
  LOGS: '/observability/logs',
  LOG_DETAIL: '/observability/logs/:id',
} as const;

export function isPlatformDiagnosticPath(pathname: string): boolean {
  return pathname === OBSERVABILITY_PATHS.STATE_BROKER;
}
