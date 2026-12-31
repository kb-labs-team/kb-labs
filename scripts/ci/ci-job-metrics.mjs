#!/usr/bin/env node
// Data-driven CI/CD job & step telemetry collector and reporter.
// Read-only against the GitHub Actions API (uses GITHUB_TOKEN/GH_TOKEN REST fetch
// when present, falling back to `gh api` for local authenticated sessions).
//
// Usage:
//   node scripts/ci/ci-job-metrics.mjs collect --repo <owner/repo> --workflows <csv> --limit <N> --out <json>
//   node scripts/ci/ci-job-metrics.mjs report --input <json> [--baseline <json>] [--threshold-pct 20] [--slo <json>] [--slo-out <json>] [--summary-out <md>] [--format markdown|json]

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { percentile } from './delivery-metrics.mjs';

const execFileAsync = promisify(execFile);

const MINUTE = 60_000;
const SECOND = 1_000;
const PAGE = 100;
const CONCURRENCY = 6;
const TOP_N = 10;

/** GitHub-hosted runner billing multipliers per minute. */
export const RUNNER_MULTIPLIERS = Object.freeze({
  linux: 1,
  windows: 2,
  macos: 10,
});

const round2 = (value) => (value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 100) / 100);
const round4 = (value) => (value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10_000) / 10_000);
const ms = (iso) => {
  if (!iso) return NaN;
  return Date.parse(iso);
};

/** Compute summary statistics and linear-interpolated percentiles for numeric values. */
export function computePercentiles(values) {
  const numeric = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (numeric.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, max: null, mean: null };
  }
  const sorted = [...numeric].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: round2(sorted[0]),
    p50: round2(percentile(sorted, 50)),
    p95: round2(percentile(sorted, 95)),
    max: round2(sorted[sorted.length - 1]),
    mean: round2(sum / sorted.length),
  };
}

/** Detect runner OS family from a GitHub Actions job object. */
export function detectRunnerOs(job) {
  const labels = (job?.labels ?? []).map((l) => String(l).toLowerCase());
  if (labels.some((l) => l.includes('macos') || l.includes('darwin'))) return 'macos';
  if (labels.some((l) => l.includes('windows') || l.startsWith('win'))) return 'windows';
  if (labels.some((l) => l.includes('ubuntu') || l.includes('linux'))) return 'linux';
  const name = String(job?.runner_name ?? '').toLowerCase();
  if (name.includes('macos')) return 'macos';
  if (name.includes('windows')) return 'windows';
  return 'linux';
}

function jobDurationMs(job) {
  if (!job || job.conclusion === 'skipped') return null;
  const start = ms(job.started_at);
  const end = ms(job.completed_at);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
}

/**
 * Estimate GitHub Actions billable minutes across a list of jobs.
 * Each executed job minute is rounded up (Math.ceil) before applying the OS multiplier
 * (linux=1x, windows=2x, macos=10x), matching GitHub billing semantics.
 */
export function estimateBillableMinutes(jobs) {
  const byOs = {
    linux: { jobs: 0, wallMinutes: 0, rawBilledMinutes: 0, billableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.linux },
    windows: { jobs: 0, wallMinutes: 0, rawBilledMinutes: 0, billableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.windows },
    macos: { jobs: 0, wallMinutes: 0, rawBilledMinutes: 0, billableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.macos },
  };
  let selfHostedJobs = 0;

  for (const job of jobs ?? []) {
    const durationMs = jobDurationMs(job);
    if (durationMs === null) continue;
    const os = detectRunnerOs(job);
    const labels = (job?.labels ?? []).map((l) => String(l).toLowerCase());
    if (labels.includes('self-hosted')) selfHostedJobs += 1;

    const wallMin = durationMs / MINUTE;
    const rawBilledMin = durationMs === 0 ? 0 : Math.ceil(durationMs / MINUTE);
    const bucket = byOs[os];
    bucket.jobs += 1;
    bucket.wallMinutes += wallMin;
    bucket.rawBilledMinutes += rawBilledMin;
    bucket.billableMinutes += rawBilledMin * bucket.multiplier;
  }

  for (const bucket of Object.values(byOs)) {
    bucket.wallMinutes = round2(bucket.wallMinutes);
  }

  const totalWallMinutes = round2(byOs.linux.wallMinutes + byOs.windows.wallMinutes + byOs.macos.wallMinutes);
  const totalBillableMinutes = byOs.linux.billableMinutes + byOs.windows.billableMinutes + byOs.macos.billableMinutes;
  const macosSharePct = totalBillableMinutes === 0 ? 0 : round2((byOs.macos.billableMinutes / totalBillableMinutes) * 100);

  return {
    totalWallMinutes,
    totalBillableMinutes,
    macosSharePct,
    selfHostedJobs,
    byOs,
  };
}

function getJobsForRun(jobsByRun, runId) {
  if (!jobsByRun) return [];
  if (jobsByRun instanceof Map) {
    return jobsByRun.get(runId) ?? jobsByRun.get(String(runId)) ?? jobsByRun.get(Number(runId)) ?? [];
  }
  return jobsByRun[runId] ?? jobsByRun[String(runId)] ?? [];
}

function workflowIdForRun(run) {
  if (run?.workflowFile) return run.workflowFile;
  if (typeof run?.path === 'string' && run.path.length > 0) {
    const parts = run.path.split('/');
    return parts[parts.length - 1];
  }
  return run?.name ?? 'unknown';
}

function countConclusions(items) {
  const counts = { success: 0, failure: 0, cancelled: 0, skipped: 0, timed_out: 0, other: 0 };
  for (const item of items) {
    const c = item?.conclusion ?? 'other';
    if (c === 'success' || c === 'failure' || c === 'cancelled' || c === 'skipped' || c === 'timed_out') {
      counts[c] += 1;
    } else {
      counts.other += 1;
    }
  }
  return counts;
}

function rate(numerator, denominator) {
  if (denominator <= 0) return 0;
  return round4(numerator / denominator);
}

function computeFlakeStats(runs) {
  const bySha = new Map();
  let retriedRuns = 0;
  for (const r of runs) {
    if ((r.run_attempt ?? 1) > 1) retriedRuns += 1;
    if (r.head_sha && (r.conclusion === 'success' || r.conclusion === 'failure' || r.conclusion === 'timed_out')) {
      const entry = bySha.get(r.head_sha) ?? { success: 0, failure: 0 };
      if (r.conclusion === 'success') entry.success += 1;
      if (r.conclusion === 'failure' || r.conclusion === 'timed_out') entry.failure += 1;
      bySha.set(r.head_sha, entry);
    }
  }
  const flakyShaSet = new Set();
  for (const [sha, entry] of bySha.entries()) {
    if (entry.success > 0 && entry.failure > 0) flakyShaSet.add(sha);
  }

  let flakyRuns = 0;
  for (const r of runs) {
    const retriedSuccess = (r.run_attempt ?? 1) > 1 && r.conclusion === 'success';
    const shaFlakeFailure =
      (r.conclusion === 'failure' || r.conclusion === 'timed_out') && r.head_sha && flakyShaSet.has(r.head_sha);
    if (retriedSuccess || shaFlakeFailure) flakyRuns += 1;
  }

  const measured = runs.filter(
    (r) => r.conclusion === 'success' || r.conclusion === 'failure' || r.conclusion === 'timed_out',
  ).length;

  return {
    retriedRuns,
    flakyRuns,
    flakyShas: flakyShaSet.size,
    flakeRate: rate(flakyRuns, measured),
  };
}

function dominantOs(jobs) {
  const counts = { linux: 0, windows: 0, macos: 0 };
  for (const j of jobs) counts[detectRunnerOs(j)] += 1;
  if (counts.macos >= counts.windows && counts.macos >= counts.linux && counts.macos > 0) return 'macos';
  if (counts.windows >= counts.linux && counts.windows > 0) return 'windows';
  return 'linux';
}

function runQueueStartMs(run) {
  // For reruns (run_attempt > 1), run_started_at marks when the rerun began queuing/running;
  // using created_at would inflate queue time by hours or days since the original run.
  if ((run?.run_attempt ?? 1) > 1 && run?.run_started_at) {
    return ms(run.run_started_at);
  }
  return ms(run?.created_at);
}

/**
 * Aggregate per-workflow, per-job, and per-step telemetry from GitHub Actions runs and jobs.
 * Splits `ci-pr.yml` runs by `event` (`pull_request` / `merge_group`) into sibling entries
 * (`ci-pr.yml:pull_request`, `ci-pr.yml:merge_group`) alongside overall `ci-pr.yml`, without
 * double-counting totals, jobs, or steps.
 */
export function aggregateWorkflowMetrics(runs, jobsByRun) {
  const safeRuns = runs ?? [];
  const workflowBuckets = new Map();
  const splitBuckets = new Map();
  const jobBuckets = new Map();
  const stepBuckets = new Map();
  const allJobs = [];

  const getOrCreateBucket = (map, key, name) => {
    let b = map.get(key);
    if (!b) {
      b = {
        workflow: key,
        name: name ?? key,
        runs: [],
        jobs: [],
        durationsMin: [],
        queueWaitsMin: [],
      };
      map.set(key, b);
    }
    return b;
  };

  for (const run of safeRuns) {
    const workflow = workflowIdForRun(run);
    const bucket = getOrCreateBucket(workflowBuckets, workflow, run.name ?? workflow);
    bucket.runs.push(run);

    const splitKey =
      workflow === 'ci-pr.yml' && (run.event === 'pull_request' || run.event === 'merge_group')
        ? `${workflow}:${run.event}`
        : null;
    const splitBucket = splitKey ? getOrCreateBucket(splitBuckets, splitKey, `${run.name ?? workflow} (${run.event})`) : null;
    if (splitBucket) splitBucket.runs.push(run);

    const jobs = getJobsForRun(jobsByRun, run.id);
    bucket.jobs.push(...jobs);
    if (splitBucket) splitBucket.jobs.push(...jobs);
    allJobs.push(...jobs);

    const startedJobs = jobs
      .map((j) => ({ start: ms(j.started_at), end: ms(j.completed_at), conclusion: j.conclusion }))
      .filter((t) => !Number.isNaN(t.start) && t.conclusion !== 'skipped');

    const queuedAt = runQueueStartMs(run);
    if (startedJobs.length > 0 && !Number.isNaN(queuedAt)) {
      const firstStart = Math.min(...startedJobs.map((t) => t.start));
      if (firstStart >= queuedAt) {
        const waitMin = (firstStart - queuedAt) / MINUTE;
        bucket.queueWaitsMin.push(waitMin);
        if (splitBucket) splitBucket.queueWaitsMin.push(waitMin);
      }
    }

    if (run.conclusion === 'success' || run.conclusion === 'failure' || run.conclusion === 'timed_out') {
      const timedJobs = startedJobs.filter((t) => !Number.isNaN(t.end) && t.end >= t.start && t.conclusion !== 'cancelled');
      let durationMin = null;
      if (timedJobs.length > 0) {
        const firstStart = Math.min(...timedJobs.map((t) => t.start));
        const lastEnd = Math.max(...timedJobs.map((t) => t.end));
        durationMin = (lastEnd - firstStart) / MINUTE;
      } else {
        const fallbackStart = ms(run.run_started_at ?? run.created_at);
        const fallbackEnd = ms(run.updated_at);
        if (!Number.isNaN(fallbackStart) && !Number.isNaN(fallbackEnd) && fallbackEnd >= fallbackStart) {
          durationMin = (fallbackEnd - fallbackStart) / MINUTE;
        }
      }
      if (durationMin !== null) {
        bucket.durationsMin.push(durationMin);
        if (splitBucket) splitBucket.durationsMin.push(durationMin);
      }
    }

    for (const job of jobs) {
      const jobKey = `${workflow}::${job.name}`;
      const jb = jobBuckets.get(jobKey) ?? {
        key: jobKey,
        workflow,
        name: job.name,
        jobs: [],
        durationsMin: [],
        queueWaitsMin: [],
      };
      jb.jobs.push(job);
      const dMs = jobDurationMs(job);
      if (dMs !== null && job.conclusion !== 'cancelled') {
        jb.durationsMin.push(dMs / MINUTE);
      }
      const jCreated = ms(job.created_at);
      const jStarted = ms(job.started_at);
      if (job.conclusion !== 'skipped' && !Number.isNaN(jCreated) && !Number.isNaN(jStarted) && jStarted >= jCreated) {
        jb.queueWaitsMin.push((jStarted - jCreated) / MINUTE);
      }
      jobBuckets.set(jobKey, jb);

      for (const step of job.steps ?? []) {
        if (!step?.name || step.conclusion === 'skipped') continue;
        const stepKey = `${workflow}::${job.name}::${step.name}`;
        const sb = stepBuckets.get(stepKey) ?? {
          key: stepKey,
          workflow,
          job: job.name,
          name: step.name,
          steps: [],
          durationsSec: [],
        };
        sb.steps.push(step);
        const sStart = ms(step.started_at);
        const sEnd = ms(step.completed_at);
        if (step.conclusion !== 'cancelled' && !Number.isNaN(sStart) && !Number.isNaN(sEnd) && sEnd >= sStart) {
          sb.durationsSec.push((sEnd - sStart) / SECOND);
        }
        stepBuckets.set(stepKey, sb);
      }
    }
  }

  const jobs = [...jobBuckets.values()]
    .map((jb) => {
      const conclusions = countConclusions(jb.jobs);
      const evaluated = conclusions.success + conclusions.failure + conclusions.timed_out;
      const billable = estimateBillableMinutes(jb.jobs);
      return {
        key: jb.key,
        workflow: jb.workflow,
        name: jb.name,
        os: dominantOs(jb.jobs),
        runs: jb.jobs.length,
        conclusions,
        failureRate: rate(conclusions.failure + conclusions.timed_out, evaluated),
        cancelRate: rate(conclusions.cancelled, jb.jobs.length),
        durationMin: computePercentiles(jb.durationsMin),
        queueWaitMin: computePercentiles(jb.queueWaitsMin),
        billableMinutes: billable.totalBillableMinutes,
        wallMinutes: billable.totalWallMinutes,
      };
    })
    .sort((a, b) => (b.durationMin.p95 ?? -1) - (a.durationMin.p95 ?? -1) || (b.durationMin.p50 ?? -1) - (a.durationMin.p50 ?? -1) || (b.durationMin.max ?? -1) - (a.durationMin.max ?? -1));

  const steps = [...stepBuckets.values()]
    .map((sb) => {
      const conclusions = countConclusions(sb.steps);
      const evaluated = conclusions.success + conclusions.failure + conclusions.timed_out;
      return {
        key: sb.key,
        workflow: sb.workflow,
        job: sb.job,
        name: sb.name,
        runs: sb.steps.length,
        conclusions,
        failureRate: rate(conclusions.failure + conclusions.timed_out, evaluated),
        durationSec: computePercentiles(sb.durationsSec),
      };
    })
    .sort((a, b) => (b.durationSec.p95 ?? -1) - (a.durationSec.p95 ?? -1) || (b.durationSec.p50 ?? -1) - (a.durationSec.p50 ?? -1) || (b.durationSec.max ?? -1) - (a.durationSec.max ?? -1));

  const summarizeBucket = (wb) => {
    const conclusions = countConclusions(wb.runs);
    const evaluated = conclusions.success + conclusions.failure + conclusions.timed_out;
    const flake = computeFlakeStats(wb.runs);
    const billable = estimateBillableMinutes(wb.jobs);
    return {
      workflow: wb.workflow,
      name: wb.name,
      runs: wb.runs.length,
      conclusions,
      failureRate: rate(conclusions.failure + conclusions.timed_out, evaluated),
      cancelRate: rate(conclusions.cancelled, wb.runs.length),
      retriedRuns: flake.retriedRuns,
      flakyRuns: flake.flakyRuns,
      flakyShas: flake.flakyShas,
      flakeRate: flake.flakeRate,
      durationMin: computePercentiles(wb.durationsMin),
      queueWaitMin: computePercentiles(wb.queueWaitsMin),
      billable,
    };
  };

  const primaryWorkflows = [...workflowBuckets.values()].map(summarizeBucket);
  const splitWorkflows = [...splitBuckets.values()].map(summarizeBucket);
  const workflows = [...primaryWorkflows, ...splitWorkflows]
    .sort((a, b) => b.billable.totalBillableMinutes - a.billable.totalBillableMinutes || a.workflow.localeCompare(b.workflow));

  const totalConclusions = countConclusions(safeRuns);
  const totalEvaluated = totalConclusions.success + totalConclusions.failure + totalConclusions.timed_out;
  const allQueueWaits = [...workflowBuckets.values()].flatMap((wb) => wb.queueWaitsMin);
  const allDurations = [...workflowBuckets.values()].flatMap((wb) => wb.durationsMin);
  const totalBillable = estimateBillableMinutes(allJobs);

  let totalFlakyRuns = 0;
  let totalRetriedRuns = 0;
  let totalFlakyShas = 0;
  for (const wf of primaryWorkflows) {
    totalFlakyRuns += wf.flakyRuns;
    totalRetriedRuns += wf.retriedRuns;
    totalFlakyShas += wf.flakyShas;
  }

  return {
    totals: {
      runs: safeRuns.length,
      jobs: allJobs.length,
      conclusions: totalConclusions,
      failureRate: rate(totalConclusions.failure + totalConclusions.timed_out, totalEvaluated),
      cancelRate: rate(totalConclusions.cancelled, safeRuns.length),
      retriedRuns: totalRetriedRuns,
      flakyRuns: totalFlakyRuns,
      flakyShas: totalFlakyShas,
      flakeRate: rate(totalFlakyRuns, totalEvaluated),
      durationMin: computePercentiles(allDurations),
      queueWaitMin: computePercentiles(allQueueWaits),
      billable: totalBillable,
    },
    workflows,
    jobs,
    topSlowestJobs: jobs.filter((j) => j.durationMin.count > 0).slice(0, TOP_N),
    topSlowestSteps: steps.filter((s) => s.durationSec.count > 0).slice(0, TOP_N),
  };
}

function unwrapMetrics(input) {
  return input?.metrics ?? input;
}

/**
 * Compare current aggregated metrics against a baseline and flag p95 duration regressions
 * (> thresholdPct%) or failure-rate spikes (> thresholdPct percentage points).
 */
export function detectRegressions(current, baseline, thresholdPct = 20) {
  const cur = unwrapMetrics(current);
  const base = unwrapMetrics(baseline);
  if (!cur || !base) return [];

  const regressions = [];
  const failureThreshold = thresholdPct / 100;

  const checkPair = (scope, workflow, job, curEntry, baseEntry) => {
    const curP95 = curEntry?.durationMin?.p95;
    const baseP95 = baseEntry?.durationMin?.p95;
    if (
      typeof curP95 === 'number' &&
      typeof baseP95 === 'number' &&
      baseP95 > 0 &&
      (curEntry?.durationMin?.count ?? 0) > 0 &&
      (baseEntry?.durationMin?.count ?? 0) > 0
    ) {
      const deltaPct = ((curP95 - baseP95) / baseP95) * 100;
      if (deltaPct > thresholdPct) {
        regressions.push({
          scope,
          workflow,
          job,
          metric: 'p95_duration_min',
          baseline: round2(baseP95),
          current: round2(curP95),
          delta: round2(curP95 - baseP95),
          deltaPct: round2(deltaPct),
          thresholdPct,
          severity: deltaPct >= thresholdPct * 2 ? 'critical' : 'warning',
        });
      }
    }

    const curFail = curEntry?.failureRate;
    const baseFail = baseEntry?.failureRate;
    if (typeof curFail === 'number' && typeof baseFail === 'number') {
      const delta = curFail - baseFail;
      if (delta > failureThreshold) {
        const deltaPp = round2(delta * 100);
        regressions.push({
          scope,
          workflow,
          job,
          metric: 'failure_rate',
          baseline: round2(baseFail * 100),
          current: round2(curFail * 100),
          delta: deltaPp,
          deltaPct: baseFail > 0 ? round2((delta / baseFail) * 100) : null,
          thresholdPct,
          severity: delta >= failureThreshold * 2 ? 'critical' : 'warning',
        });
      }
    }
  };

  const baseWorkflows = new Map((base.workflows ?? []).map((w) => [w.workflow, w]));
  for (const wf of cur.workflows ?? []) {
    const bw = baseWorkflows.get(wf.workflow);
    if (bw) checkPair('workflow', wf.workflow, null, wf, bw);
  }

  const baseJobs = new Map((base.jobs ?? []).map((j) => [j.key ?? `${j.workflow}::${j.name}`, j]));
  for (const job of cur.jobs ?? []) {
    const key = job.key ?? `${job.workflow}::${job.name}`;
    const bj = baseJobs.get(key);
    if (bj) checkPair('job', job.workflow, job.name, job, bj);
  }

  return regressions.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    if (a.scope !== b.scope) return a.scope === 'workflow' ? -1 : 1;
    return (b.deltaPct ?? b.delta ?? 0) - (a.deltaPct ?? a.delta ?? 0);
  });
}

function classifySloStatus(value, def) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'NO_DATA';
  if (def.direction === 'gte') {
    if (value >= def.target) return 'GREEN';
    if (value <= def.breach) return 'BREACH';
    if (value <= def.warn) return 'WARN';
    return 'GREEN';
  }
  // default: 'lte' (lower is better)
  if (value <= def.target) return 'GREEN';
  if (value >= def.breach) return 'BREACH';
  if (value >= def.warn) return 'WARN';
  return 'GREEN';
}

function evaluatedCount(entry) {
  const c = entry?.conclusions;
  if (!c) return 0;
  return (c.success ?? 0) + (c.failure ?? 0) + (c.timed_out ?? 0);
}

/**
 * Evaluate a telemetry report against the CI/CD SLO contract (`scripts/ci/ci-slo.json`)
 * and produce a `kb.ci-slo-snapshot/v1` snapshot with per-metric traffic-light status.
 */
export function evaluateSlo(report, sloContract) {
  const metrics = unwrapMetrics(report);
  const workflows = metrics?.workflows ?? [];
  const totals = metrics?.totals ?? {};
  const byWf = new Map(workflows.map((w) => [w.workflow, w]));

  const prWf = byWf.get('ci-pr.yml:pull_request') ?? byWf.get('ci-pr.yml') ?? null;
  const mqWf = byWf.get('ci-pr.yml:merge_group') ?? null;
  const ciWf = byWf.get('ci.yml') ?? null;
  const nightlyWf = byWf.get('nightly-user-journey.yml') ?? null;
  const canaryDeliverWf = byWf.get('release-deliver-canary.yml') ?? null;
  const releaseTrainWf = byWf.get('release-train.yml') ?? null;

  const values = {
    pr_small_p50_min: prWf?.durationMin?.p50 ?? null,
    pr_small_p95_min: prWf?.durationMin?.p95 ?? null,
    mq_p50_min: mqWf?.durationMin?.p50 ?? null,
    mq_p95_min: mqWf?.durationMin?.p95 ?? null,
    mq_wait_p95_min: mqWf?.queueWaitMin?.p95 ?? null,
    mq_first_pass_rate_pct: mqWf && evaluatedCount(mqWf) > 0 ? round2((1 - mqWf.failureRate) * 100) : null,
    master_p50_min: ciWf?.durationMin?.p50 ?? null,
    master_p95_min: ciWf?.durationMin?.p95 ?? null,
    master_green_uptime_pct: ciWf && evaluatedCount(ciWf) > 0 ? round2((1 - ciWf.failureRate) * 100) : null,
    nightly_p95_min: nightlyWf?.durationMin?.p95 ?? null,
    canary_deliver_p95_min: canaryDeliverWf?.durationMin?.p95 ?? null,
    stable_p50_min: releaseTrainWf?.durationMin?.p50 ?? null,
    stable_p95_min: releaseTrainWf?.durationMin?.p95 ?? null,
    flake_rate_pct: evaluatedCount(totals) > 0 ? round2(totals.flakeRate * 100) : null,
    cache_usage_gb: typeof report?.cacheUsage?.gb === 'number' ? report.cacheUsage.gb : null,
    pr_runner_min: prWf && prWf.runs > 0 ? round2(prWf.billable.totalBillableMinutes / prWf.runs) : null,
    mq_runner_min: mqWf && mqWf.runs > 0 ? round2(mqWf.billable.totalBillableMinutes / mqWf.runs) : null,
    macos_billing_share_pct: (totals?.billable?.totalBillableMinutes ?? 0) > 0 ? totals.billable.macosSharePct : null,
  };

  const evaluated = [];
  const summary = { green: 0, warn: 0, breach: 0, noData: 0, total: 0 };
  for (const [id, def] of Object.entries(sloContract?.metrics ?? {})) {
    const rawValue = Object.hasOwn(values, id) ? values[id] : null;
    const value = typeof rawValue === 'number' && Number.isFinite(rawValue) ? round2(rawValue) : null;
    const status = classifySloStatus(value, def);
    summary.total += 1;
    if (status === 'GREEN') summary.green += 1;
    else if (status === 'WARN') summary.warn += 1;
    else if (status === 'BREACH') summary.breach += 1;
    else summary.noData += 1;
    evaluated.push({
      id,
      group: def.group,
      label: def.label,
      value,
      unit: def.unit,
      status,
      target: def.target,
      warn: def.warn,
      breach: def.breach,
    });
  }

  const overallStatus = summary.breach > 0
    ? 'BREACH'
    : summary.warn > 0
      ? 'WARN'
      : summary.green > 0
        ? 'GREEN'
        : 'NO_DATA';
  const rawCache = report?.cacheUsage;
  const cacheUsage = rawCache
    && typeof rawCache.bytes === 'number' && Number.isFinite(rawCache.bytes) && rawCache.bytes >= 0
    && typeof rawCache.gb === 'number' && Number.isFinite(rawCache.gb) && rawCache.gb >= 0
    && typeof rawCache.count === 'number' && Number.isInteger(rawCache.count) && rawCache.count >= 0
    ? { bytes: rawCache.bytes, gb: rawCache.gb, count: rawCache.count }
    : undefined;

  return {
    schemaVersion: 'kb.ci-slo-snapshot/v1',
    generatedAt: report?.generatedAt ?? new Date().toISOString(),
    repo: report?.repo ?? 'unknown',
    windowDays: sloContract?.windowDays ?? 7,
    overallStatus,
    summary,
    ...(cacheUsage ? { cacheUsage } : {}),
    metrics: evaluated,
  };
}

const fmt = (value, suffix = '') => (value === null || value === undefined ? 'n/a' : `${value}${suffix}`);
const fmtPct = (ratio) => (ratio === null || ratio === undefined ? 'n/a' : `${round2(ratio * 100)}%`);
const esc = (value) => String(value ?? '').replace(/[|]/g, '\\|').replace(/\r?\n/g, ' ');
const statusBadge = (status) => {
  if (status === 'GREEN') return '🟢 GREEN';
  if (status === 'WARN') return '🟡 WARN';
  if (status === 'BREACH') return '🔴 BREACH';
  return '⚪ NO_DATA';
};

/** Render a Markdown CI telemetry dashboard suitable for $GITHUB_STEP_SUMMARY. */
export function formatMetricsMarkdown(report, regressions = [], sloSnapshot = null) {
  const metrics = unwrapMetrics(report);
  const metaRepo = report?.repo ?? 'unknown';
  const metaDate = report?.generatedAt ? String(report.generatedAt).slice(0, 19).replace('T', ' ') + 'Z' : 'n/a';
  const limitLabel = report?.limit ? ` · limit=${report.limit}/workflow` : '';
  const { totals, workflows = [], topSlowestJobs = [], topSlowestSteps = [] } = metrics;
  const cacheLabel = report?.cacheUsage
    ? `${fmt(report.cacheUsage.gb, ' GB')} (${report.cacheUsage.count} caches)`
    : 'n/a';

  const lines = [
    `## CI Job & Step Telemetry — ${esc(metaRepo)}`,
    '',
    `Generated: \`${metaDate}\`${limitLabel}`,
    '',
    '### Executive Summary',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Completed runs analyzed | ${totals.runs} (${totals.jobs} jobs) |`,
    `| Total wall time | ${fmt(totals.billable.totalWallMinutes, ' min')} |`,
    `| Estimated billable minutes | **${fmt(totals.billable.totalBillableMinutes, ' min')}** (macOS: ${fmt(totals.billable.macosSharePct, '%')}) |`,
    `| Actions cache usage | ${cacheLabel} |`,
    `| Failure rate | ${fmtPct(totals.failureRate)} (${totals.conclusions.failure + totals.conclusions.timed_out}/${totals.conclusions.success + totals.conclusions.failure + totals.conclusions.timed_out}) |`,
    `| Cancel rate | ${fmtPct(totals.cancelRate)} (${totals.conclusions.cancelled}/${totals.runs}) |`,
    `| Flake rate | ${fmtPct(totals.flakeRate)} (${totals.flakyRuns} flaky runs, ${totals.retriedRuns} retried, ${totals.flakyShas} flaky SHAs) |`,
    `| Queue wait (p50 / p95) | ${fmt(totals.queueWaitMin.p50, ' min')} / ${fmt(totals.queueWaitMin.p95, ' min')} |`,
    '',
  ];

  if (sloSnapshot?.metrics?.length) {
    lines.push(
      '### SLO Status',
      '',
      `Summary: ${sloSnapshot.summary.green} GREEN · ${sloSnapshot.summary.warn} WARN · ${sloSnapshot.summary.breach} BREACH · ${sloSnapshot.summary.noData} NO_DATA`,
      '',
      '| Status | Group | Metric | Value | Target | Warn | Breach |',
      '|---|---|---|---:|---:|---:|---:|',
    );
    for (const m of sloSnapshot.metrics) {
      const valStr = m.value === null || m.value === undefined ? 'n/a' : `${m.value} ${m.unit}`;
      lines.push(
        `| ${statusBadge(m.status)} | ${esc(m.group)} | ${esc(m.label)} | ${valStr} | ${m.target} ${m.unit} | ${m.warn} ${m.unit} | ${m.breach} ${m.unit} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '### Regression Check',
    '',
  );

  if (regressions.length === 0) {
    lines.push('No regressions detected against baseline.');
  } else {
    lines.push('| Severity | Scope | Target | Metric | Baseline | Current | Delta |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const r of regressions) {
      const target = r.job ? `${esc(r.workflow)} / ${esc(r.job)}` : esc(r.workflow);
      const isFail = r.metric === 'failure_rate';
      const unit = isFail ? '%' : ' min';
      const deltaStr = isFail ? `+${r.delta} pp` : `+${r.delta} min (+${r.deltaPct}%)`;
      lines.push(`| ${r.severity} | ${r.scope} | ${target} | ${r.metric} | ${r.baseline}${unit} | ${r.current}${unit} | ${deltaStr} |`);
    }
  }

  lines.push(
    '',
    '### Workflows',
    '',
    '| Workflow | Runs | p50 (min) | p95 (min) | max (min) | Queue p50/p95 | Fail % | Cancel % | Flake % | Wall (min) | Billable (min) | macOS % |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const wf of workflows) {
    lines.push(
      `| ${esc(wf.workflow)} | ${wf.runs} | ${fmt(wf.durationMin.p50)} | ${fmt(wf.durationMin.p95)} | ${fmt(wf.durationMin.max)} | ${fmt(wf.queueWaitMin.p50)} / ${fmt(wf.queueWaitMin.p95)} | ${fmtPct(wf.failureRate)} | ${fmtPct(wf.cancelRate)} | ${fmtPct(wf.flakeRate)} | ${fmt(wf.billable.totalWallMinutes)} | ${fmt(wf.billable.totalBillableMinutes)} | ${fmt(wf.billable.macosSharePct, '%')} |`,
    );
  }

  lines.push(
    '',
    '### Billable Minutes by Runner OS (GitHub Multipliers)',
    '',
    '| Runner OS | Multiplier | Jobs | Wall (min) | Billed Raw (min) | Billable (min) |',
    '|---|---:|---:|---:|---:|---:|',
  );
  for (const os of ['linux', 'windows', 'macos']) {
    const b = totals.billable.byOs[os];
    lines.push(`| ${os} | ${b.multiplier}x | ${b.jobs} | ${fmt(b.wallMinutes)} | ${b.rawBilledMinutes} | ${b.billableMinutes} |`);
  }

  lines.push(
    '',
    '### Top 10 Slowest Jobs (by p95 duration)',
    '',
    '| Job | Workflow | OS | n | p50 (min) | p95 (min) | max (min) | mean (min) | Fail % | Billable (min) |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const j of topSlowestJobs) {
    lines.push(
      `| ${esc(j.name)} | ${esc(j.workflow)} | ${j.os} | ${j.durationMin.count} | ${fmt(j.durationMin.p50)} | ${fmt(j.durationMin.p95)} | ${fmt(j.durationMin.max)} | ${fmt(j.durationMin.mean)} | ${fmtPct(j.failureRate)} | ${fmt(j.billableMinutes)} |`,
    );
  }

  lines.push(
    '',
    '### Top 10 Slowest Steps (by p95 duration)',
    '',
    '| Step | Job | Workflow | n | p50 (s) | p95 (s) | max (s) | mean (s) | Fail % |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|',
  );
  for (const s of topSlowestSteps) {
    lines.push(
      `| ${esc(s.name)} | ${esc(s.job)} | ${esc(s.workflow)} | ${s.durationSec.count} | ${fmt(s.durationSec.p50)} | ${fmt(s.durationSec.p95)} | ${fmt(s.durationSec.max)} | ${fmt(s.durationSec.mean)} | ${fmtPct(s.failureRate)} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

async function mapLimit(items, fn, concurrency = CONCURRENCY) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * SECOND, MAX_RETRY_DELAY_MS);
  }
  return null;
}

function isRetryableGhError(err) {
  const detail = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
  return /\bHTTP\s+(?:429|500|502|503|504)\b|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up)\b/i.test(detail);
}

/**
 * Create a read-only GitHub API client. Uses native fetch with GITHUB_TOKEN/GH_TOKEN
 * when provided (ideal for GitHub Actions), falling back to `gh api` locally.
 */
export function createGitHubClient(env = process.env, options = {}) {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 1000);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const apiBase = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  if (token) {
    return {
      async json(path) {
        const cleanPath = path.replace(/^\/+/, '');
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          let res;
          try {
            res = await fetchImpl(`${apiBase}/${cleanPath}`, {
              headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'kb-labs-ci-job-metrics',
              },
            });
          } catch (err) {
            if (attempt >= maxAttempts) throw err;
            await sleepImpl(Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS));
            continue;
          }
          if (res.ok) return res.json();
          const text = await res.text().catch(() => '');
          if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxAttempts) {
            const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
            const delayMs = retryAfterMs ?? Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
            await sleepImpl(delayMs);
            continue;
          }
          throw new Error(`GitHub API GET ${cleanPath} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
        }
      },
    };
  }
  return {
    async json(path) {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const { stdout } = await execFileAsync('gh', ['api', path], { maxBuffer: 256 * 1024 * 1024 });
          return JSON.parse(stdout);
        } catch (err) {
          if (!isRetryableGhError(err) || attempt >= maxAttempts) throw err;
          await sleepImpl(Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS));
        }
      }
    },
  };
}

async function fetchWorkflowRuns(gh, repo, workflowFile, limit) {
  const collected = [];
  for (let page = 1; collected.length < limit; page += 1) {
    const perPage = Math.min(PAGE, limit - collected.length);
    const data = await gh.json(
      `repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?status=completed&per_page=${perPage}&page=${page}`,
    );
    const batch = data?.workflow_runs ?? [];
    for (const run of batch) {
      collected.push({ ...run, workflowFile });
    }
    if (batch.length < perPage) break;
  }
  return collected.slice(0, limit);
}

async function fetchAllJobsForRun(gh, repo, runId) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const data = await gh.json(`repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=${PAGE}&page=${page}`);
    const batch = data?.jobs ?? [];
    jobs.push(...batch);
    if (batch.length < PAGE || (typeof data?.total_count === 'number' && jobs.length >= data.total_count)) break;
  }
  return jobs;
}

async function fetchCacheUsage(gh, repo) {
  try {
    const data = await gh.json(`repos/${repo}/actions/cache/usage`);
    const bytes = data?.active_caches_size_in_bytes;
    const count = data?.active_caches_count;
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null;
    return {
      bytes,
      gb: round2(bytes / (1024 ** 3)),
      count: typeof count === 'number' && Number.isFinite(count) ? count : 0,
    };
  } catch {
    return null;
  }
}

export async function collectTelemetry({ gh, repo, workflows, limit = 15, now = new Date() }) {
  const allRuns = [];
  for (const wf of workflows) {
    const runs = await fetchWorkflowRuns(gh, repo, wf, limit);
    allRuns.push(...runs);
  }

  const jobsByRun = new Map();
  await mapLimit(allRuns, async (run) => {
    const jobs = await fetchAllJobsForRun(gh, repo, run.id);
    jobsByRun.set(run.id, jobs);
  });

  const cacheUsage = await fetchCacheUsage(gh, repo);
  const metrics = aggregateWorkflowMetrics(allRuns, jobsByRun);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    repo,
    workflowsRequested: workflows,
    limit,
    cacheUsage,
    metrics,
  };
}

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag.startsWith('--')) throw new Error(`unexpected argument "${flag}"`);
    if (value === undefined) throw new Error(`${flag} requires a value`);
    out[flag.slice(2)] = value;
  }
  return out;
}

function writeFileEnsuringDir(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'collect') {
    const flags = parseFlags(rest);
    const repo = flags.repo;
    const workflows = (flags.workflows ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const limit = flags.limit ? Number(flags.limit) : 15;
    const outPath = flags.out;
    if (!repo) throw new Error('--repo is required');
    if (workflows.length === 0) throw new Error('--workflows is required (comma-separated filenames)');
    if (!Number.isInteger(limit) || limit <= 0) throw new Error(`--limit must be a positive integer, got "${flags.limit}"`);
    if (!outPath) throw new Error('--out is required');

    const gh = createGitHubClient();
    const report = await collectTelemetry({ gh, repo, workflows, limit });
    writeFileEnsuringDir(outPath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(
      `Collected ${report.metrics.totals.runs} runs / ${report.metrics.totals.jobs} jobs across ${workflows.length} workflows -> ${outPath}\n`,
    );
    return;
  }

  if (command === 'report') {
    const flags = parseFlags(rest);
    const inputPath = flags.input;
    if (!inputPath) throw new Error('--input is required');
    const thresholdPct = flags['threshold-pct'] !== undefined ? Number(flags['threshold-pct']) : 20;
    if (!Number.isFinite(thresholdPct) || thresholdPct < 0) {
      throw new Error(`--threshold-pct must be a non-negative number, got "${flags['threshold-pct']}"`);
    }
    const format = flags.format ?? 'markdown';
    if (format !== 'markdown' && format !== 'json') {
      throw new Error(`--format must be "markdown" or "json", got "${format}"`);
    }

    const rawInput = JSON.parse(readFileSync(inputPath, 'utf8'));
    const report = rawInput.metrics
      ? rawInput
      : {
          schemaVersion: 1,
          generatedAt: rawInput.generatedAt ?? new Date().toISOString(),
          repo: rawInput.repo ?? 'unknown',
          limit: rawInput.limit,
          metrics: aggregateWorkflowMetrics(rawInput.runs ?? [], rawInput.jobsByRun ?? {}),
        };

    const baseline = flags.baseline ? JSON.parse(readFileSync(flags.baseline, 'utf8')) : null;
    const regressions = baseline ? detectRegressions(report, baseline, thresholdPct) : [];
    if (flags['slo-out'] && !flags.slo) {
      throw new Error('--slo-out requires --slo');
    }
    const sloContract = flags.slo ? JSON.parse(readFileSync(flags.slo, 'utf8')) : null;
    const sloSnapshot = sloContract ? evaluateSlo(report, sloContract) : null;
    if (flags['slo-out'] && sloSnapshot) {
      writeFileEnsuringDir(flags['slo-out'], `${JSON.stringify(sloSnapshot, null, 2)}\n`);
    }
    const markdown = formatMetricsMarkdown(report, regressions, sloSnapshot);

    if (flags['summary-out']) {
      writeFileEnsuringDir(flags['summary-out'], markdown);
    }

    if (format === 'json') {
      const payload = sloSnapshot ? { report, regressions, slo: sloSnapshot } : { report, regressions };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  throw new Error(`unknown command "${command ?? ''}" (expected "collect" or "report")`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`ci-job-metrics: ${error.message}\n`);
    process.exit(1);
  });
}
