/**
 * Pure, browser-safe helpers for the Studio Release Reliability Analytics view.
 *
 * IMPORTANT: Never import Node builtins or `src/core/*` runtime code here —
 * this module is bundled into the Studio Module Federation remote.
 */

import type {
  RateMetric,
  ReliabilityAnalyticsResponse,
  ReliabilityExecutionDetail,
  ReleaseAttemptOutcome,
  ReleaseAttemptRecord,
  ReleaseEventRecord,
  ReleaseFailureClass,
} from '../../contracts/schema/reliability.schema.js';

export function formatRateWithDenominator(rate: RateMetric | null | undefined): string {
  if (!rate || rate.value === null || rate.denominator === 0) {
    return `— (n=${rate?.denominator ?? 0})`;
  }
  const pct = Math.round(rate.value * 100);
  return `${pct}% (${rate.numerator}/${rate.denominator})`;
}

export function formatRatePercent(rate: RateMetric | null | undefined): string {
  if (!rate || rate.value === null || rate.denominator === 0) {
    return '—';
  }
  return `${Math.round(rate.value * 100)}%`;
}

export function formatDeltaBadge(delta: number | null | undefined): string | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) {
    return null;
  }
  const pp = Math.round(delta * 100);
  if (pp === 0) {
    return '0 pp';
  }
  return pp > 0 ? `+${pp} pp` : `${pp} pp`;
}

export function isReliableSample(data: ReliabilityAnalyticsResponse | null | undefined): boolean {
  if (!data || data.storageStatus === 'unavailable') {
    return false;
  }
  return data.healthState === 'ok' && data.sampleSize >= data.minSampleSize;
}

export type ReliabilityStatusDotTone = 'success' | 'warning' | 'error' | 'default';

export function resolveReliabilityHealthTone(
  data: ReliabilityAnalyticsResponse | null | undefined,
): ReliabilityStatusDotTone {
  if (!data || data.storageStatus === 'unavailable' || data.healthState === 'degraded' || !data.metrics) {
    return 'default';
  }
  if (data.healthTone) {
    return data.healthTone === 'muted' ? 'default' : data.healthTone;
  }
  if (data.healthState === 'insufficient-data' || data.sampleSize < data.minSampleSize) {
    return 'default';
  }
  const firstPass = data.metrics.firstPassSuccessRate.value;
  const effective = data.metrics.effectiveSuccessRate.value;
  if ((firstPass !== null && firstPass < 0.5) || (effective !== null && effective < 0.7)) {
    return 'error';
  }
  if ((firstPass !== null && firstPass < 0.85) || (effective !== null && effective < 0.85)) {
    return 'warning';
  }
  return 'success';
}

export function formatRollbackSummary(
  rollbackCount: number,
  rollbackSuccessRate: RateMetric | null | undefined,
  locale?: string,
): string {
  const isRu = Boolean(locale && locale.toLowerCase().startsWith('ru'));
  const label = isRu ? 'Откаты' : 'Rollbacks';
  if (rollbackCount <= 0) {
    return `${label} 0`;
  }
  if (!rollbackSuccessRate || rollbackSuccessRate.value === null || rollbackSuccessRate.denominator === 0) {
    return `${label} ${rollbackCount}`;
  }
  const pct = Math.round(rollbackSuccessRate.value * 100);
  return isRu
    ? `${label} ${rollbackCount} (${pct}% успешно)`
    : `${label} ${rollbackCount} (${pct}% ok)`;
}

export type OverviewHealthSummary =
  | { kind: 'degraded'; healthTone: 'warning' }
  | { kind: 'insufficient-data'; sampleSize: number; minSampleSize: number; stale: boolean; healthTone: 'default' }
  | {
      kind: 'ok';
      firstPassText: string;
      retryRecoveryText: string;
      rollbackCount: number;
      sampleSize: number;
      stale: boolean;
      healthTone: ReliabilityStatusDotTone;
    };

export function resolveOverviewHealthSummary(
  data: ReliabilityAnalyticsResponse | null | undefined,
): OverviewHealthSummary | null {
  if (!data) {
    return null;
  }
  if (data.storageStatus === 'unavailable' || data.healthState === 'degraded' || !data.metrics) {
    return { kind: 'degraded', healthTone: 'warning' };
  }
  if (data.healthState === 'insufficient-data' || data.sampleSize < data.minSampleSize) {
    return {
      kind: 'insufficient-data',
      sampleSize: data.sampleSize,
      minSampleSize: data.minSampleSize,
      stale: data.stale,
      healthTone: 'default',
    };
  }
  return {
    kind: 'ok',
    firstPassText: formatRateWithDenominator(data.metrics.firstPassSuccessRate),
    retryRecoveryText: formatRateWithDenominator(data.metrics.retryRecoveryRate),
    rollbackCount: data.metrics.rollbackCount,
    sampleSize: data.sampleSize,
    stale: data.stale,
    healthTone: resolveReliabilityHealthTone(data),
  };
}

export function outcomeTone(
  outcome: ReleaseAttemptOutcome,
): 'success' | 'warning' | 'error' | 'info' | 'default' {
  switch (outcome) {
    case 'success':
      return 'success';
    case 'failure':
    case 'timed_out':
      return 'error';
    case 'cancelled':
      return 'warning';
    case 'in_progress':
      return 'info';
    default:
      return 'default';
  }
}

export function failureClassTagVariant(
  failureClass: ReleaseFailureClass,
): 'error' | 'warning' | 'info' | 'default' {
  switch (failureClass) {
    case 'package-content':
    case 'policy-gate':
      return 'error';
    case 'ci-infrastructure':
    case 'environment':
    case 'test-harness':
      return 'warning';
    case 'suspected-flake':
      return 'info';
    default:
      return 'default';
  }
}

/**
 * Non-green semantic colors for Failure Taxonomy bars so CI/runner failures
 * never read as healthy green.
 */
export function failureClassBarColor(failureClass: ReleaseFailureClass): string {
  switch (failureClass) {
    case 'package-content':
    case 'policy-gate':
      return 'var(--error)';
    case 'ci-infrastructure':
      return 'var(--status-error-text, var(--error))';
    case 'test-harness':
      return 'var(--warning)';
    case 'environment':
      return 'var(--info)';
    case 'suspected-flake':
      return 'var(--text-secondary)';
    default:
      return 'var(--text-tertiary)';
  }
}

export function formatAttemptRunUrl(
  attempt: Pick<ReleaseAttemptRecord, 'runUrl' | 'attempt'>,
): string | undefined {
  if (!attempt.runUrl) {
    return undefined;
  }
  if (/\/attempts\/\d+/.test(attempt.runUrl)) {
    return attempt.runUrl;
  }
  if (/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/?$/.test(attempt.runUrl)) {
    return `${attempt.runUrl.replace(/\/$/, '')}/attempts/${attempt.attempt}`;
  }
  return attempt.runUrl;
}

export function localizeReliabilityEvent(
  evt: Pick<ReleaseEventRecord, 'kind' | 'attempt' | 'summary'>,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  switch (evt.kind) {
    case 'started':
      return t('reliability.event.started', { attempt: evt.attempt }, `Execution started (attempt #${evt.attempt})`);
    case 'attempt_failed':
      return t('reliability.event.attemptFailed', { attempt: evt.attempt }, `Attempt #${evt.attempt} failed`);
    case 'retried':
      return t('reliability.event.retried', { attempt: evt.attempt }, `Retry attempt #${evt.attempt} started`);
    case 'succeeded':
      return evt.attempt > 1
        ? t('reliability.event.recovered', { attempt: evt.attempt }, `Recovered on attempt #${evt.attempt}`)
        : t('reliability.event.succeeded', { attempt: evt.attempt }, 'Execution succeeded');
    case 'failed':
      return t('reliability.event.failed', { attempt: evt.attempt }, `Execution failed (attempt #${evt.attempt})`);
    case 'cancelled':
      return t('reliability.event.cancelled', { attempt: evt.attempt }, `Execution cancelled (attempt #${evt.attempt})`);
    case 'rollback_recorded':
      return t('reliability.event.rollback', { attempt: evt.attempt }, 'Rollback recorded');
    case 'classified':
      return evt.summary || t('reliability.event.classified', { attempt: evt.attempt }, 'Failure classified');
    default:
      return evt.summary;
  }
}

export function buildReliabilityCliCommand(
  exec: Pick<ReliabilityExecutionDetail, 'operation' | 'channel'>,
): string {
  const parts = ['kb release reliability show', '--window 30d'];
  if (exec.channel && exec.channel !== 'unknown') {
    parts.push(`--channel ${exec.channel}`);
  }
  if (exec.operation && exec.operation !== 'unknown') {
    parts.push(`--operation ${exec.operation}`);
  }
  return parts.join(' ');
}

export type ReleaseSloStatus = 'GREEN' | 'WARN' | 'BREACH' | 'NO_DATA';

export interface ReleaseSloMetricInput {
  id: string;
  group: 'ci' | 'release' | 'resources';
  label: string;
  value: number | null;
  unit: string;
  status: ReleaseSloStatus;
  target: number;
  warn: number;
  breach: number;
  consecutiveBreaches?: number;
}

export interface ReleaseSloSnapshotInput {
  schemaVersion: 'kb.ci-slo-snapshot/v1';
  generatedAt: string;
  repo: string;
  windowDays: number;
  overallStatus: ReleaseSloStatus;
  breachCount?: number;
  warnCount?: number;
  consecutiveBreachAlerts?: string[];
  metrics: ReleaseSloMetricInput[];
}

export interface ReleaseSloTile {
  id: string;
  label: string;
  valueText: string;
  targetText: string;
  status: ReleaseSloStatus;
  tone: 'success' | 'warning' | 'error' | 'muted';
  consecutiveBreaches: number;
}

export interface ReleaseSloSlice {
  generatedAt: string;
  windowDays: number;
  overallStatus: ReleaseSloStatus;
  tiles: ReleaseSloTile[];
  hasBreach: boolean;
  hasWarn: boolean;
  consecutiveBreachIds: string[];
}

export const RELEASE_SLO_METRIC_ORDER = [
  'canary_e2e_p50_min',
  'canary_e2e_p95_min',
  'rc_p50_min',
  'rc_p95_min',
  'stable_p50_min',
  'stable_p95_min',
  'canary_deliver_p95_min',
  'canary_success_rate_pct',
  'rollback_mttr_min',
] as const;

export function formatSloValue(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  if (unit === 'pct') {
    return `${value}%`;
  }
  if (unit === 'min') {
    return `${value} min`;
  }
  if (unit === 'gb') {
    return `${value} GB`;
  }
  if (unit === 'mb') {
    return `${value} MB`;
  }
  return String(value);
}

export function sloStatusToTone(status: ReleaseSloStatus): 'success' | 'warning' | 'error' | 'muted' {
  switch (status) {
    case 'GREEN':
      return 'success';
    case 'WARN':
      return 'warning';
    case 'BREACH':
      return 'error';
    default:
      return 'muted';
  }
}

export function computeOverallSloStatus(statuses: ReleaseSloStatus[]): ReleaseSloStatus {
  if (statuses.length === 0 || statuses.every((s) => s === 'NO_DATA')) {
    return 'NO_DATA';
  }
  if (statuses.includes('BREACH')) {
    return 'BREACH';
  }
  if (statuses.includes('WARN')) {
    return 'WARN';
  }
  return 'GREEN';
}

export function extractReleaseSloSlice(
  snapshot: ReleaseSloSnapshotInput | null | undefined,
): ReleaseSloSlice | null {
  if (!snapshot || !Array.isArray(snapshot.metrics)) {
    return null;
  }
  const orderIndex = new Map<string, number>(
    RELEASE_SLO_METRIC_ORDER.map((id, idx) => [id, idx]),
  );
  const releaseMetrics = snapshot.metrics
    .filter((metric) => metric.group === 'release')
    .slice()
    .sort((a, b) => {
      const idxA = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const idxB = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return idxA - idxB || a.id.localeCompare(b.id);
    });

  if (releaseMetrics.length === 0) {
    return null;
  }

  const tiles: ReleaseSloTile[] = releaseMetrics.map((metric) => ({
    id: metric.id,
    label: metric.label,
    valueText: formatSloValue(metric.value, metric.unit),
    targetText: formatSloValue(metric.target, metric.unit),
    status: metric.status,
    tone: sloStatusToTone(metric.status),
    consecutiveBreaches: metric.consecutiveBreaches ?? 0,
  }));

  const overallStatus = computeOverallSloStatus(tiles.map((tile) => tile.status));
  const consecutiveBreachIds = tiles
    .filter((tile) => tile.consecutiveBreaches >= 2)
    .map((tile) => tile.id);

  return {
    generatedAt: snapshot.generatedAt,
    windowDays: snapshot.windowDays,
    overallStatus,
    tiles,
    hasBreach: overallStatus === 'BREACH',
    hasWarn: overallStatus === 'WARN',
    consecutiveBreachIds,
  };
}
