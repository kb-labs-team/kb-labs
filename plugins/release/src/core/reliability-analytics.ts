/**
 * Deterministic failure classification, secret redaction, and honest analytics
 * aggregation for Release Reliability Analytics.
 *
 * Pure, side-effect-free calculations over canonical ledger records.
 * Reuses `classifyFailure` (`./run-report/classify.ts`) and
 * `redactCredentialText` (`./train/manifest.ts`).
 */

import type {
  CfrScope,
  FailureTaxonomyItem,
  RateMetric,
  ReliabilityAnalyticsResponse,
  ReliabilityChannel,
  ReliabilityDeltas,
  ReliabilityExecutionDetail,
  ReliabilityHealthState,
  ReliabilityHealthTone,
  ReliabilityMatrixRow,
  ReliabilityMetricsSummary,
  ReliabilityStorageStatus,
  ReliabilityWindow,
  ReleaseAttemptOutcome,
  ReleaseAttemptRecord,
  ReleaseEventRecord,
  ReleaseFailureClass,
  ReleaseOperation,
  ReleaseTrack,
  ReleaseExecutionRecord,
} from '../contracts/schema/reliability.schema.js';
import { classifyFailure, type FailureSignals } from './run-report/classify.js';
import { redactCredentialText } from './train/manifest.js';

export const RELIABILITY_CLASSIFIER_VERSION = '1.0' as const;
export const MIN_RELIABILITY_SAMPLE_SIZE = 5 as const;
export const RELIABILITY_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const MAX_FAILURE_SUMMARY_LENGTH = 240;

const WINDOW_DURATION_MS: Record<ReliabilityWindow, number> = {
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '90d': 90 * 24 * 60 * 60 * 1000,
};

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]+/g,
  /([?&](?:token|access_token|api_key|key|sig|signature)=)[^&\s]+/gi,
];

const POLICY_GATE_RE =
  /approval required|approval rejected|not approved|policy(?:\s|-)?gate|branch protection|credential forbidden|forbidden credential|digest mismatch|release-case gate|missing digest|TRAIN_CREDENTIAL_FORBIDDEN|unauthorized\b|403 Forbidden/i;

const TEST_HARNESS_RE =
  /playwright|vitest|\bjest\b|kb-journey|e2e assertion|test suite failed|assertion failed|snapshot mismatch|smoke (?:check|test|assertion) failed|expect\(.*\) to/i;

const JOB_TEST_HARNESS_RE = /smoke|e2e|journey|fixture|test-harness/i;
const JOB_ENVIRONMENT_RE =
  /deliver|registry|tarball|\bnpm\b|\b404\b|\b429\b|\b5xx\b|\b5\d\d\b|network|timeout|rate[- ]?limit/i;
const JOB_POLICY_GATE_RE =
  /gate|policy|approval|provenance|\bsha\b|mismatch|protection|security/i;
const JOB_PACKAGE_CONTENT_RE =
  /build|pack|typecheck|lint|compile|bundle|undeclared/i;

const COMPLETED_OUTCOMES = new Set<ReleaseAttemptOutcome>([
  'success',
  'failure',
  'cancelled',
  'timed_out',
]);

const FAILURE_OUTCOMES = new Set<ReleaseAttemptOutcome>([
  'failure',
  'cancelled',
  'timed_out',
]);

export function redactAndTruncateSummary(
  text: string | null | undefined,
  maxLen: number = MAX_FAILURE_SUMMARY_LENGTH,
): string {
  if (!text) {
    return '';
  }
  let sanitized = redactCredentialText(text);
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    sanitized = sanitized.replace(pattern, (match, prefix?: string) =>
      typeof prefix === 'string' && prefix.length > 0 ? `${prefix}[REDACTED]` : '[REDACTED]',
    );
  }
  const collapsed = sanitized.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export interface ReliabilityFailureJobSignal {
  name: string;
  conclusion: string | null;
  stepsCount: number;
  failedStepName?: string;
}

export interface ReliabilityFailureSignals extends FailureSignals {
  failedJobs?: ReliabilityFailureJobSignal[];
  recoveredOnLaterAttempt?: boolean;
}

export interface ReliabilityClassification {
  failureClass: ReleaseFailureClass;
  rule: string;
  summary: string;
  classifierVersion: string;
}

function classifyJobText(text: string): { failureClass: ReleaseFailureClass; rule: string } | null {
  if (!text) {
    return null;
  }
  if (JOB_TEST_HARNESS_RE.test(text)) {
    return { failureClass: 'test-harness', rule: 'job-test-harness' };
  }
  if (JOB_ENVIRONMENT_RE.test(text)) {
    return { failureClass: 'environment', rule: 'job-environment' };
  }
  if (JOB_POLICY_GATE_RE.test(text)) {
    return { failureClass: 'policy-gate', rule: 'job-policy-gate' };
  }
  if (JOB_PACKAGE_CONTENT_RE.test(text)) {
    return { failureClass: 'package-content', rule: 'job-package-content' };
  }
  return null;
}

export function classifyReliabilityFailure(
  signals: ReliabilityFailureSignals,
): ReliabilityClassification {
  const combined = [signals.error, signals.stderr, signals.stdout].filter(Boolean).join('\n');
  const failedJobs = signals.failedJobs ?? [];

  // 1. Zero-step failing job -> runner starvation (CI infrastructure)
  const zeroStepJob = failedJobs.find((j) => j.stepsCount === 0);
  if (zeroStepJob) {
    return {
      failureClass: 'ci-infrastructure',
      rule: 'zero-step-runner-starvation',
      summary: redactAndTruncateSummary(
        signals.error || `${zeroStepJob.name} (0 steps — runner starvation)`,
      ),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 2. Reuse existing deterministic classifier for explicit error/log signatures
  const base = classifyFailure(signals);
  if (
    base.classification === 'package-content' ||
    base.classification === 'ci-infrastructure' ||
    base.classification === 'environment'
  ) {
    return {
      failureClass: base.classification,
      rule: base.rule,
      summary: redactAndTruncateSummary(signals.error || base.rootCause),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 3. Policy & approval gates in error text
  if (POLICY_GATE_RE.test(combined)) {
    return {
      failureClass: 'policy-gate',
      rule: 'policy-gate',
      summary: redactAndTruncateSummary(signals.error || combined),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 4. Test harness & E2E/smoke assertions in error text
  if (TEST_HARNESS_RE.test(combined)) {
    return {
      failureClass: 'test-harness',
      rule: 'test-harness',
      summary: redactAndTruncateSummary(signals.error || combined),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 5. GitHub Actions job/step signals (failed step names take priority over job names)
  if (failedJobs.length > 0) {
    const failedStepText = failedJobs
      .map((j) => j.failedStepName)
      .filter((s): s is string => Boolean(s))
      .join('\n');
    const stepMatch = classifyJobText(failedStepText);
    if (stepMatch) {
      return {
        ...stepMatch,
        summary: redactAndTruncateSummary(signals.error || failedStepText),
        classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
      };
    }

    const jobNameText = failedJobs.map((j) => j.name).filter(Boolean).join('\n');
    const jobMatch = classifyJobText(jobNameText);
    if (jobMatch) {
      return {
        ...jobMatch,
        summary: redactAndTruncateSummary(signals.error || jobNameText),
        classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
      };
    }
  }

  // 6. Suspected flake (transient network / timeout)
  if (base.classification === 'suspected-flake') {
    return {
      failureClass: 'suspected-flake',
      rule: base.rule,
      summary: redactAndTruncateSummary(signals.error || base.rootCause),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 7. Retried and succeeded on a later attempt with no stronger signal
  if (signals.recoveredOnLaterAttempt) {
    return {
      failureClass: 'suspected-flake',
      rule: 'recovered-on-retry',
      summary: redactAndTruncateSummary(signals.error || 'Recovered on subsequent retry attempt'),
      classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
    };
  }

  // 8. Fallback
  return {
    failureClass: 'unknown',
    rule: base.rule,
    summary: redactAndTruncateSummary(signals.error || base.rootCause),
    classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
  };
}

function makeRate(numerator: number, denominator: number): RateMetric {
  return {
    value: denominator > 0 ? numerator / denominator : null,
    numerator,
    denominator,
  };
}

function computePercentiles(durations: number[]): {
  medianMs: number | null;
  p95Ms: number | null;
  maxMs: number | null;
} {
  const valid = durations
    .filter((d) => Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) {
    return { medianMs: null, p95Ms: null, maxMs: null };
  }
  const mid = Math.floor(valid.length / 2);
  const medianMs =
    valid.length % 2 === 1
      ? valid[mid]!
      : (valid[mid - 1]! + valid[mid]!) / 2;

  const p95Idx = Math.min(valid.length - 1, Math.max(0, Math.ceil(valid.length * 0.95) - 1));
  const p95Ms = valid[p95Idx]!;
  const maxMs = valid[valid.length - 1]!;
  return { medianMs, p95Ms, maxMs };
}

function isProductionExecution(exec: ReleaseExecutionRecord): boolean {
  const op: string = exec.operation;
  return op === 'promote' || op === 'deploy' || (op === 'publish' && exec.channel === 'stable');
}

function computeHealthTone(
  metrics: ReliabilityMetricsSummary,
  minSampleSize: number,
): ReliabilityHealthTone {
  if (metrics.sampleSize < minSampleSize) {
    return 'muted';
  }
  const firstPass = metrics.firstPassSuccessRate.value ?? 0;
  const effective = metrics.effectiveSuccessRate.value ?? 0;
  if (firstPass < 0.5 || effective < 0.7) {
    return 'error';
  }
  if (firstPass < 0.85 || effective < 0.85) {
    return 'warning';
  }
  return 'success';
}

function summarizeExecutions(
  records: ReleaseExecutionRecord[],
  cfrScope: CfrScope = 'production',
): ReliabilityMetricsSummary {
  const completed = records.filter((r) => COMPLETED_OUTCOMES.has(r.finalOutcome));
  const sampleSize = completed.length;

  const firstPassOk = completed.filter((r) => r.firstAttemptOutcome === 'success').length;
  const effectiveOk = completed.filter((r) => r.finalOutcome === 'success').length;
  const firstPassFailed = completed.filter((r) => FAILURE_OUTCOMES.has(r.firstAttemptOutcome));
  const recovered = firstPassFailed.filter((r) => r.recoveredOnRetry && r.finalOutcome === 'success').length;
  const cfrPopulation =
    cfrScope === 'production' ? completed.filter(isProductionExecution) : completed;
  const changeFailures = cfrPopulation.filter(
    (r) => r.finalOutcome !== 'success' || r.isRollback,
  ).length;

  const rollbacks = completed.filter((r) => r.isRollback);
  const rollbackOk = rollbacks.filter((r) => r.finalOutcome === 'success').length;

  const durations = completed
    .map((r) => r.durationMs)
    .filter((d): d is number => d !== undefined && Number.isFinite(d) && d >= 0);
  const { medianMs, p95Ms, maxMs } = computePercentiles(durations);

  return {
    sampleSize,
    firstPassSuccessRate: makeRate(firstPassOk, sampleSize),
    effectiveSuccessRate: makeRate(effectiveOk, sampleSize),
    retryRecoveryRate: makeRate(recovered, firstPassFailed.length),
    changeFailureRate: makeRate(changeFailures, cfrPopulation.length),
    rollbackCount: rollbacks.length,
    rollbackSuccessRate: makeRate(rollbackOk, rollbacks.length),
    medianMs,
    p95Ms,
    maxMs,
  };
}

function diffOrNull(current: number | null, prior: number | null): number | null {
  if (current === null || prior === null) {
    return null;
  }
  return current - prior;
}

function computeDeltas(
  current: ReliabilityMetricsSummary,
  prior: ReliabilityMetricsSummary,
): ReliabilityDeltas {
  return {
    firstPassSuccessRate: diffOrNull(
      current.firstPassSuccessRate.value,
      prior.firstPassSuccessRate.value,
    ),
    effectiveSuccessRate: diffOrNull(
      current.effectiveSuccessRate.value,
      prior.effectiveSuccessRate.value,
    ),
    retryRecoveryRate: diffOrNull(
      current.retryRecoveryRate.value,
      prior.retryRecoveryRate.value,
    ),
    changeFailureRate: diffOrNull(
      current.changeFailureRate.value,
      prior.changeFailureRate.value,
    ),
    medianMs: diffOrNull(current.medianMs, prior.medianMs),
  };
}

function buildMatrix(completed: ReleaseExecutionRecord[]): ReliabilityMatrixRow[] {
  const groups = new Map<string, ReleaseExecutionRecord[]>();
  for (const exec of completed) {
    const key = `${exec.operation}:${exec.track}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(exec);
    } else {
      groups.set(key, [exec]);
    }
  }

  const rows: ReliabilityMatrixRow[] = [];
  for (const [key, items] of groups.entries()) {
    const summary = summarizeExecutions(items);
    const first = items[0]!;
    const failureCounts = new Map<ReleaseFailureClass, number>();
    let recoveredCount = 0;
    let failureCount = 0;
    for (const item of items) {
      if (item.recoveredOnRetry && item.finalOutcome === 'success') {
        recoveredCount++;
      }
      if (item.finalOutcome !== 'success') {
        failureCount++;
      }
      if (item.failureClass) {
        failureCounts.set(item.failureClass, (failureCounts.get(item.failureClass) ?? 0) + 1);
      }
    }
    let topFailureClass: ReleaseFailureClass | null = null;
    let topCount = 0;
    for (const [fc, count] of failureCounts.entries()) {
      if (count > topCount) {
        topCount = count;
        topFailureClass = fc;
      }
    }
    rows.push({
      key,
      operation: first.operation,
      track: first.track,
      sampleSize: summary.sampleSize,
      firstPassSuccessRate: summary.firstPassSuccessRate,
      effectiveSuccessRate: summary.effectiveSuccessRate,
      retryRecoveryRate: summary.retryRecoveryRate,
      recoveredCount,
      failureCount,
      rollbackCount: summary.rollbackCount,
      medianMs: summary.medianMs,
      p95Ms: summary.p95Ms,
      maxMs: summary.maxMs,
      topFailureClass,
    });
  }

  return rows.sort(
    (a, b) =>
      b.sampleSize - a.sampleSize ||
      a.operation.localeCompare(b.operation) ||
      a.track.localeCompare(b.track),
  );
}

function buildFailureTaxonomy(completed: ReleaseExecutionRecord[]): FailureTaxonomyItem[] {
  const counts = new Map<ReleaseFailureClass, { count: number; topSummary: string | null }>();
  let total = 0;

  for (const exec of completed) {
    const hadFailure =
      FAILURE_OUTCOMES.has(exec.firstAttemptOutcome) || FAILURE_OUTCOMES.has(exec.finalOutcome);
    if (!hadFailure) {
      continue;
    }
    const fc: ReleaseFailureClass = exec.failureClass ?? 'unknown';
    total++;
    const existing = counts.get(fc);
    if (existing) {
      existing.count++;
      if (!existing.topSummary && exec.failureSummary) {
        existing.topSummary = exec.failureSummary;
      }
    } else {
      counts.set(fc, {
        count: 1,
        topSummary: exec.failureSummary ?? null,
      });
    }
  }

  if (total === 0) {
    return [];
  }

  return Array.from(counts.entries())
    .map(([failureClass, info]) => ({
      failureClass,
      count: info.count,
      share: info.count / total,
      topSummary: info.topSummary,
    }))
    .sort((a, b) => b.count - a.count || a.failureClass.localeCompare(b.failureClass));
}

export interface ComputeReliabilityInput {
  storageStatus: ReliabilityStorageStatus;
  window: ReliabilityWindow;
  executions: ReleaseExecutionRecord[];
  attempts: ReleaseAttemptRecord[];
  events: ReleaseEventRecord[];
  lastSyncedAt: string | null;
  repo?: string | null;
  channel?: ReliabilityChannel;
  operation?: ReleaseOperation;
  track?: ReleaseTrack;
  cfrScope?: CfrScope;
  minSampleSize?: number;
  staleAfterMs?: number;
  limit?: number;
  now?: Date;
}

export function computeReliabilityAnalytics(
  input: ComputeReliabilityInput,
): ReliabilityAnalyticsResponse {
  const now = input.now ?? new Date();
  const cfrScope: CfrScope = input.cfrScope ?? 'production';
  const minSampleSize = input.minSampleSize ?? MIN_RELIABILITY_SAMPLE_SIZE;
  const staleAfterMs = input.staleAfterMs ?? RELIABILITY_STALE_THRESHOLD_MS;
  const windowMs = WINDOW_DURATION_MS[input.window];
  const windowEndMs = now.getTime();
  const windowStartMs = windowEndMs - windowMs;
  const priorStartMs = windowStartMs - windowMs;

  const windowStart = new Date(windowStartMs).toISOString();
  const windowEnd = new Date(windowEndMs).toISOString();

  if (input.storageStatus === 'unavailable') {
    return {
      storageStatus: 'unavailable',
      healthState: 'degraded',
      healthTone: 'muted',
      cfrScope,
      window: input.window,
      windowStart,
      windowEnd,
      lastSyncedAt: null,
      stale: true,
      minSampleSize,
      sampleSize: 0,
      repo: input.repo ?? null,
      metrics: null,
      priorWindowMetrics: null,
      deltas: null,
      matrix: [],
      failureTaxonomy: [],
      executions: [],
    };
  }

  const lastSyncMs = input.lastSyncedAt ? Date.parse(input.lastSyncedAt) : NaN;
  const stale =
    !input.lastSyncedAt ||
    Number.isNaN(lastSyncMs) ||
    windowEndMs - lastSyncMs > staleAfterMs;

  const filtered = input.executions.filter((exec) => {
    if (input.channel && exec.channel !== input.channel) {
      return false;
    }
    if (input.operation && exec.operation !== input.operation) {
      return false;
    }
    if (input.track && exec.track !== input.track) {
      return false;
    }
    return true;
  });

  const currentExecs: ReleaseExecutionRecord[] = [];
  const priorExecs: ReleaseExecutionRecord[] = [];

  for (const exec of filtered) {
    const ts = Date.parse(exec.startedAt);
    if (Number.isNaN(ts)) {
      continue;
    }
    if (ts >= windowStartMs && ts <= windowEndMs) {
      currentExecs.push(exec);
    } else if (ts >= priorStartMs && ts < windowStartMs) {
      priorExecs.push(exec);
    }
  }

  const currentCompleted = currentExecs.filter((r) => COMPLETED_OUTCOMES.has(r.finalOutcome));
  const metrics = summarizeExecutions(currentExecs, cfrScope);
  const priorWindowMetrics = summarizeExecutions(priorExecs, cfrScope);
  const deltas = computeDeltas(metrics, priorWindowMetrics);

  const healthState: ReliabilityHealthState =
    metrics.sampleSize < minSampleSize ? 'insufficient-data' : 'ok';
  const healthTone = computeHealthTone(metrics, minSampleSize);

  const attemptsByExec = new Map<string, ReleaseAttemptRecord[]>();
  for (const att of input.attempts) {
    const list = attemptsByExec.get(att.executionId);
    if (list) {
      list.push(att);
    } else {
      attemptsByExec.set(att.executionId, [att]);
    }
  }

  const eventsByExec = new Map<string, ReleaseEventRecord[]>();
  for (const evt of input.events) {
    const list = eventsByExec.get(evt.executionId);
    if (list) {
      list.push(evt);
    } else {
      eventsByExec.set(evt.executionId, [evt]);
    }
  }

  const sortedExecs = [...currentExecs].sort((a, b) =>
    a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0,
  );
  const limit = input.limit ?? 60;
  const executions: ReliabilityExecutionDetail[] = sortedExecs.slice(0, limit).map((exec) => ({
    ...exec,
    attempts: (attemptsByExec.get(exec.executionId) ?? []).sort((a, b) => a.attempt - b.attempt),
    events: (eventsByExec.get(exec.executionId) ?? []).sort((a, b) =>
      a.occurredAt.localeCompare(b.occurredAt),
    ),
  }));

  const resolvedRepo =
    input.repo ??
    sortedExecs.find((e) => e.repo && e.repo !== 'local')?.repo ??
    null;

  return {
    storageStatus: 'available',
    healthState,
    healthTone,
    cfrScope,
    window: input.window,
    windowStart,
    windowEnd,
    lastSyncedAt: input.lastSyncedAt,
    stale,
    minSampleSize,
    sampleSize: metrics.sampleSize,
    repo: resolvedRepo,
    metrics,
    priorWindowMetrics,
    deltas,
    matrix: buildMatrix(currentCompleted),
    failureTaxonomy: buildFailureTaxonomy(currentCompleted),
    executions,
  };
}
