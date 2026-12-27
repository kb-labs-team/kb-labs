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

export type OverviewHealthSummary =
  | { kind: 'degraded' }
  | { kind: 'insufficient-data'; sampleSize: number; minSampleSize: number; stale: boolean }
  | {
      kind: 'ok';
      firstPassText: string;
      retryRecoveryText: string;
      rollbackCount: number;
      sampleSize: number;
      stale: boolean;
    };

export function resolveOverviewHealthSummary(
  data: ReliabilityAnalyticsResponse | null | undefined,
): OverviewHealthSummary | null {
  if (!data) {
    return null;
  }
  if (data.storageStatus === 'unavailable' || data.healthState === 'degraded' || !data.metrics) {
    return { kind: 'degraded' };
  }
  if (data.healthState === 'insufficient-data' || data.sampleSize < data.minSampleSize) {
    return {
      kind: 'insufficient-data',
      sampleSize: data.sampleSize,
      minSampleSize: data.minSampleSize,
      stale: data.stale,
    };
  }
  return {
    kind: 'ok',
    firstPassText: formatRateWithDenominator(data.metrics.firstPassSuccessRate),
    retryRecoveryText: formatRateWithDenominator(data.metrics.retryRecoveryRate),
    rollbackCount: data.metrics.rollbackCount,
    sampleSize: data.sampleSize,
    stale: data.stale,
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

export function buildReliabilityCliCommand(
  exec: Pick<ReliabilityExecutionDetail, 'operation' | 'channel'>,
): string {
  const parts = ['kb release reliability', '--window 30d'];
  if (exec.channel && exec.channel !== 'unknown') {
    parts.push(`--channel ${exec.channel}`);
  }
  if (exec.operation && exec.operation !== 'unknown') {
    parts.push(`--operation ${exec.operation}`);
  }
  return parts.join(' ');
}
