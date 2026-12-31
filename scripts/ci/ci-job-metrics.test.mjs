import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  RUNNER_MULTIPLIERS,
  aggregateWorkflowMetrics,
  collectTelemetry,
  computePercentiles,
  createGitHubClient,
  detectRegressions,
  detectRunnerOs,
  estimateBillableMinutes,
  evaluateSlo,
  formatMetricsMarkdown,
} from './ci-job-metrics.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./ci-job-metrics.mjs', import.meta.url));
const MINUTE = 60_000;
const BASE_MS = Date.parse('2026-12-20T00:00:00Z');
const iso = (minOffset) => new Date(BASE_MS + minOffset * MINUTE).toISOString();
const isoSec = (secOffset) => new Date(BASE_MS + secOffset * 1000).toISOString();

function makeJob({
  id = 1,
  name = 'Build',
  labels = ['ubuntu-latest'],
  conclusion = 'success',
  createdMin = 0,
  startMin = 1,
  endMin = 3,
  steps = [],
}) {
  return {
    id,
    name,
    labels,
    conclusion,
    created_at: iso(createdMin),
    started_at: startMin === null ? null : iso(startMin),
    completed_at: endMin === null ? null : iso(endMin),
    steps,
  };
}

function makeRun({
  id,
  workflowFile = 'ci-pr.yml',
  name = 'CI PR',
  conclusion = 'success',
  run_attempt = 1,
  head_sha = `sha-${id}`,
  createdMin = 0,
  runStartedMin = createdMin,
  updatedMin = 10,
}) {
  return {
    id,
    workflowFile,
    path: `.github/workflows/${workflowFile}`,
    name,
    conclusion,
    run_attempt,
    head_sha,
    created_at: iso(createdMin),
    run_started_at: iso(runStartedMin),
    updated_at: iso(updatedMin),
  };
}

test('computePercentiles returns count, min, p50, p95, max, mean and handles empty/non-finite input', () => {
  assert.deepEqual(computePercentiles([]), { count: 0, min: null, p50: null, p95: null, max: null, mean: null });
  assert.deepEqual(computePercentiles([NaN, null, undefined, Infinity]), {
    count: 0,
    min: null,
    p50: null,
    p95: null,
    max: null,
    mean: null,
  });

  const stats = computePercentiles([10, 2, 8, 4, 6]);
  assert.deepEqual(stats, { count: 5, min: 2, p50: 6, p95: 9.6, max: 10, mean: 6 });

  const single = computePercentiles([42]);
  assert.deepEqual(single, { count: 1, min: 42, p50: 42, p95: 42, max: 42, mean: 42 });
});

test('estimateBillableMinutes applies GitHub ceil-per-minute billing and 1x/2x/10x OS multipliers', () => {
  assert.deepEqual(RUNNER_MULTIPLIERS, { linux: 1, windows: 2, macos: 10 });
  assert.equal(detectRunnerOs({ labels: ['macos-14'] }), 'macos');
  assert.equal(detectRunnerOs({ labels: ['windows-latest'] }), 'windows');
  assert.equal(detectRunnerOs({ labels: ['ubuntu-latest'] }), 'linux');
  assert.equal(detectRunnerOs({ labels: [] }), 'linux');

  const jobs = [
    // Linux: 12 seconds -> rounds up to 1 min * 1x = 1 billable min
    {
      conclusion: 'success',
      labels: ['ubuntu-latest'],
      started_at: isoSec(0),
      completed_at: isoSec(12),
    },
    // Linux: exact 60 seconds -> 1 min * 1x = 1 billable min
    {
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      started_at: isoSec(0),
      completed_at: isoSec(60),
    },
    // Windows: 61 seconds -> rounds up to 2 min * 2x = 4 billable min
    {
      conclusion: 'success',
      labels: ['windows-latest'],
      started_at: isoSec(0),
      completed_at: isoSec(61),
    },
    // macOS: 125 seconds -> rounds up to 3 min * 10x = 30 billable min
    {
      conclusion: 'failure',
      labels: ['macos-latest'],
      started_at: isoSec(0),
      completed_at: isoSec(125),
    },
    // Skipped job -> 0 billable min
    {
      conclusion: 'skipped',
      labels: ['macos-latest'],
      started_at: isoSec(0),
      completed_at: isoSec(300),
    },
    // Zero-duration cancelled job -> 0 billable min
    {
      conclusion: 'cancelled',
      labels: ['macos-latest'],
      started_at: isoSec(0),
      completed_at: isoSec(0),
    },
  ];

  const billable = estimateBillableMinutes(jobs);
  assert.equal(billable.byOs.linux.jobs, 2);
  assert.equal(billable.byOs.linux.rawBilledMinutes, 2);
  assert.equal(billable.byOs.linux.billableMinutes, 2);

  assert.equal(billable.byOs.windows.jobs, 1);
  assert.equal(billable.byOs.windows.rawBilledMinutes, 2);
  assert.equal(billable.byOs.windows.billableMinutes, 4);

  assert.equal(billable.byOs.macos.jobs, 2);
  assert.equal(billable.byOs.macos.rawBilledMinutes, 3);
  assert.equal(billable.byOs.macos.billableMinutes, 30);

  assert.equal(billable.totalBillableMinutes, 36);
  assert.equal(billable.macosSharePct, 83.33);
});

test('aggregateWorkflowMetrics computes queue wait (handling reruns), flake rate, and top slowest jobs/steps', () => {
  const runs = [
    // Flake via same head_sha: failure then success
    makeRun({ id: 1, workflowFile: 'ci-pr.yml', head_sha: 'sha-flaky', conclusion: 'failure', createdMin: 0, updatedMin: 12 }),
    makeRun({ id: 2, workflowFile: 'ci-pr.yml', head_sha: 'sha-flaky', conclusion: 'success', createdMin: 0, updatedMin: 12 }),
    // Flake via rerun (run_attempt=2, success). Queue wait must measure from run_started_at (60), not created_at (0).
    makeRun({
      id: 3,
      workflowFile: 'ci-pr.yml',
      head_sha: 'sha-rerun',
      conclusion: 'success',
      run_attempt: 2,
      createdMin: 0,
      runStartedMin: 60,
      updatedMin: 70,
    }),
    // Clean cancelled run
    makeRun({ id: 4, workflowFile: 'ci-pr.yml', head_sha: 'sha-cancel', conclusion: 'cancelled', createdMin: 0, updatedMin: 5 }),
    // Second workflow with macOS job
    makeRun({ id: 5, workflowFile: 'installer-journey.yml', name: 'Installer Journey', head_sha: 'sha-mac', conclusion: 'success', createdMin: 0, updatedMin: 20 }),
  ];

  const jobsByRun = new Map([
    [
      1,
      [
        makeJob({
          id: 101,
          name: 'Build',
          startMin: 2,
          endMin: 12,
          conclusion: 'failure',
          steps: [
            { name: 'Compile TS', conclusion: 'failure', started_at: isoSec(120), completed_at: isoSec(600) },
            { name: 'Skipped step', conclusion: 'skipped', started_at: isoSec(600), completed_at: isoSec(900) },
          ],
        }),
      ],
    ],
    [
      2,
      [
        makeJob({
          id: 102,
          name: 'Build',
          startMin: 1,
          endMin: 9,
          conclusion: 'success',
          steps: [{ name: 'Compile TS', conclusion: 'success', started_at: isoSec(60), completed_at: isoSec(420) }],
        }),
      ],
    ],
    [
      3,
      [
        makeJob({
          id: 103,
          name: 'Build',
          createdMin: 60,
          startMin: 62,
          endMin: 68,
          conclusion: 'success',
          steps: [{ name: 'Compile TS', conclusion: 'success', started_at: isoSec(3720), completed_at: isoSec(4000) }],
        }),
      ],
    ],
    [
      4,
      [
        makeJob({ id: 104, name: 'Build', startMin: 1, endMin: 3, conclusion: 'cancelled' }),
      ],
    ],
    [
      5,
      [
        makeJob({
          id: 105,
          name: 'macOS Installer',
          labels: ['macos-latest'],
          startMin: 1,
          endMin: 16,
          conclusion: 'success',
          steps: [{ name: 'Run installer', conclusion: 'success', started_at: isoSec(60), completed_at: isoSec(900) }],
        }),
      ],
    ],
  ]);

  const metrics = aggregateWorkflowMetrics(runs, jobsByRun);
  const ciPr = metrics.workflows.find((w) => w.workflow === 'ci-pr.yml');
  const installer = metrics.workflows.find((w) => w.workflow === 'installer-journey.yml');

  assert.equal(ciPr.runs, 4);
  assert.equal(ciPr.conclusions.success, 2);
  assert.equal(ciPr.conclusions.failure, 1);
  assert.equal(ciPr.conclusions.cancelled, 1);
  assert.equal(ciPr.failureRate, 0.3333);
  assert.equal(ciPr.cancelRate, 0.25);
  assert.equal(ciPr.retriedRuns, 1);
  assert.equal(ciPr.flakyShas, 1);
  assert.equal(ciPr.flakyRuns, 2);
  assert.equal(ciPr.flakeRate, 0.6667);
  // Queue waits: run1=2, run2=1, run3=2 (from run_started_at=60!), run4=1
  assert.deepEqual(ciPr.queueWaitMin, { count: 4, min: 1, p50: 1.5, p95: 2, max: 2, mean: 1.5 });

  // Installer macOS: 15 min * 10x = 150 billable min
  assert.equal(installer.billable.totalBillableMinutes, 150);
  assert.equal(installer.billable.macosSharePct, 100);

  // Slowest job is macOS Installer (15m > Build p95 ~9.8m)
  assert.equal(metrics.topSlowestJobs[0].name, 'macOS Installer');
  assert.equal(metrics.topSlowestJobs[1].name, 'Build');
  // Cancelled Build job must not pollute duration count (3 measured, not 4)
  assert.equal(metrics.topSlowestJobs[1].durationMin.count, 3);

  // Slowest step is Run installer (840s); skipped step excluded
  assert.equal(metrics.topSlowestSteps[0].name, 'Run installer');
  assert.equal(metrics.topSlowestSteps[0].durationSec.p95, 840);
  assert.ok(metrics.topSlowestSteps.every((s) => s.name !== 'Skipped step'));
});

test('detectRegressions flags p95 duration regressions and failure-rate spikes above thresholdPct', () => {
  const baseline = {
    workflows: [
      { workflow: 'ci-pr.yml', durationMin: { count: 10, p95: 20 }, failureRate: 0.1 },
      { workflow: 'stable.yml', durationMin: { count: 10, p95: 10 }, failureRate: 0.05 },
    ],
    jobs: [
      { key: 'ci-pr.yml::Build', workflow: 'ci-pr.yml', name: 'Build', durationMin: { count: 10, p95: 10 }, failureRate: 0 },
      { key: 'ci-pr.yml::Lint', workflow: 'ci-pr.yml', name: 'Lint', durationMin: { count: 10, p95: 5 }, failureRate: 0.1 },
    ],
  };

  const current = {
    workflows: [
      // p95 +30% (>20%), failureRate +30pp (>20pp)
      { workflow: 'ci-pr.yml', durationMin: { count: 10, p95: 26 }, failureRate: 0.4 },
      // p95 +20% (equal to threshold -> NOT flagged), failureRate +10pp (NOT flagged)
      { workflow: 'stable.yml', durationMin: { count: 10, p95: 12 }, failureRate: 0.15 },
    ],
    jobs: [
      // p95 +50% (critical because >= 2 * 20%)
      { key: 'ci-pr.yml::Build', workflow: 'ci-pr.yml', name: 'Build', durationMin: { count: 10, p95: 15 }, failureRate: 0 },
      // Only failure spike (+25pp)
      { key: 'ci-pr.yml::Lint', workflow: 'ci-pr.yml', name: 'Lint', durationMin: { count: 10, p95: 5.5 }, failureRate: 0.35 },
    ],
  };

  const regs = detectRegressions(current, baseline, 20);
  assert.equal(regs.length, 4);

  const buildReg = regs.find((r) => r.job === 'Build');
  assert.equal(buildReg.metric, 'p95_duration_min');
  assert.equal(buildReg.deltaPct, 50);
  assert.equal(buildReg.severity, 'critical');

  const wfP95 = regs.find((r) => r.scope === 'workflow' && r.metric === 'p95_duration_min');
  assert.equal(wfP95.workflow, 'ci-pr.yml');
  assert.equal(wfP95.deltaPct, 30);
  assert.equal(wfP95.severity, 'warning');

  const wfFail = regs.find((r) => r.scope === 'workflow' && r.metric === 'failure_rate');
  assert.equal(wfFail.delta, 30);

  const lintFail = regs.find((r) => r.job === 'Lint');
  assert.equal(lintFail.metric, 'failure_rate');
  assert.equal(lintFail.delta, 25);

  assert.ok(regs.every((r) => r.workflow !== 'stable.yml'));
});

test('formatMetricsMarkdown renders summary, regressions, runner billing, and top slowest tables', () => {
  const metrics = aggregateWorkflowMetrics(
    [makeRun({ id: 1, workflowFile: 'ci-pr.yml', head_sha: 'a', conclusion: 'success' })],
    new Map([
      [
        1,
        [
          makeJob({
            id: 11,
            name: 'Build | TS',
            labels: ['macos-latest'],
            startMin: 1,
            endMin: 4,
            steps: [{ name: 'Compile | Check', conclusion: 'success', started_at: isoSec(60), completed_at: isoSec(180) }],
          }),
        ],
      ],
    ]),
  );

  const report = {
    schemaVersion: 1,
    generatedAt: '2026-12-20T12:00:00Z',
    repo: 'kb-labs-team/kb-labs',
    limit: 15,
    metrics,
  };

  const mdNoReg = formatMetricsMarkdown(report, []);
  assert.match(mdNoReg, /CI Job & Step Telemetry — kb-labs-team\/kb-labs/);
  assert.match(mdNoReg, /No regressions detected against baseline\./);
  assert.match(mdNoReg, /Estimated billable minutes/);
  assert.match(mdNoReg, /\| macos \| 10x \| 1 \|/);
  assert.match(mdNoReg, /Build \\\| TS/);
  assert.match(mdNoReg, /Compile \\\| Check/);

  const mdWithReg = formatMetricsMarkdown(report, [
    {
      severity: 'critical',
      scope: 'job',
      workflow: 'ci-pr.yml',
      job: 'Build | TS',
      metric: 'p95_duration_min',
      baseline: 3,
      current: 6,
      delta: 3,
      deltaPct: 100,
    },
  ]);
  assert.match(mdWithReg, /\| critical \| job \| ci-pr\.yml \/ Build \\\| TS \| p95_duration_min \| 3 min \| 6 min \| \+3 min \(\+100%\) \|/);
});

test('collectTelemetry paginates runs and jobs via injected GitHub client', async () => {
  const calls = [];
  const fakeGh = {
    async json(path) {
      calls.push(path);
      if (path.includes('/workflows/ci-pr.yml/runs')) {
        return {
          workflow_runs: [
            makeRun({ id: 10, conclusion: 'success' }),
            makeRun({ id: 11, conclusion: 'failure' }),
          ],
        };
      }
      if (path.includes('/runs/10/jobs')) {
        return { total_count: 1, jobs: [makeJob({ id: 100, name: 'Job A', startMin: 1, endMin: 3 })] };
      }
      if (path.includes('/runs/11/jobs')) {
        return { total_count: 1, jobs: [makeJob({ id: 101, name: 'Job A', startMin: 1, endMin: 5, conclusion: 'failure' })] };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };

  const report = await collectTelemetry({
    gh: fakeGh,
    repo: 'o/r',
    workflows: ['ci-pr.yml'],
    limit: 5,
    now: new Date('2026-12-20T12:00:00Z'),
  });
  assert.equal(report.metrics.totals.runs, 2);
  assert.equal(report.metrics.totals.jobs, 2);
  assert.equal(calls.length, 4);
  assert.equal(calls[3], 'repos/o/r/actions/cache/usage');
  assert.equal(report.cacheUsage, null);
});

test('CLI report subcommand emits JSON and writes markdown summary file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-job-metrics-test-'));
  try {
    const baselinePath = join(dir, 'baseline.json');
    const currentPath = join(dir, 'current.json');
    const summaryPath = join(dir, 'summary.md');

    const baseReport = {
      schemaVersion: 1,
      generatedAt: '2026-12-19T00:00:00Z',
      repo: 'o/r',
      limit: 5,
      metrics: aggregateWorkflowMetrics(
        [makeRun({ id: 1, conclusion: 'success' })],
        new Map([[1, [makeJob({ id: 10, name: 'Build', startMin: 1, endMin: 3 })]]]),
      ),
    };
    const curReport = {
      schemaVersion: 1,
      generatedAt: '2026-12-20T00:00:00Z',
      repo: 'o/r',
      limit: 5,
      metrics: aggregateWorkflowMetrics(
        [makeRun({ id: 2, conclusion: 'success' })],
        new Map([[2, [makeJob({ id: 20, name: 'Build', startMin: 1, endMin: 7 })]]]),
      ),
    };

    writeFileSync(baselinePath, JSON.stringify(baseReport));
    writeFileSync(currentPath, JSON.stringify(curReport));

    const stdout = execFileSync(
      process.execPath,
      [
        SCRIPT_PATH,
        'report',
        '--input',
        currentPath,
        '--baseline',
        baselinePath,
        '--threshold-pct',
        '20',
        '--summary-out',
        summaryPath,
        '--format',
        'json',
      ],
      { encoding: 'utf8' },
    );

    const parsed = JSON.parse(stdout);
    assert.ok(parsed.regressions.length >= 1);
    const md = readFileSync(summaryPath, 'utf8');
    assert.match(md, /p95_duration_min/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('aggregateWorkflowMetrics splits ci-pr.yml by pull_request and merge_group without double-counting totals', () => {
  const runs = [
    { ...makeRun({ id: 1, workflowFile: 'ci-pr.yml', head_sha: 'pr1', conclusion: 'success' }), event: 'pull_request' },
    { ...makeRun({ id: 2, workflowFile: 'ci-pr.yml', head_sha: 'mq1', conclusion: 'failure' }), event: 'merge_group' },
    { ...makeRun({ id: 3, workflowFile: 'ci.yml', name: 'CI', head_sha: 'm1', conclusion: 'success' }), event: 'push' },
  ];
  const jobsByRun = new Map([
    [1, [makeJob({ id: 11, name: 'Build', startMin: 1, endMin: 3, conclusion: 'success' })]],
    [2, [makeJob({ id: 12, name: 'Build', startMin: 2, endMin: 10, conclusion: 'failure' })]],
    [3, [makeJob({ id: 13, name: 'Build', startMin: 1, endMin: 12, conclusion: 'success' })]],
  ]);

  const metrics = aggregateWorkflowMetrics(runs, jobsByRun);
  assert.equal(metrics.totals.runs, 3);
  assert.equal(metrics.totals.jobs, 3);

  const overall = metrics.workflows.find((w) => w.workflow === 'ci-pr.yml');
  const prSplit = metrics.workflows.find((w) => w.workflow === 'ci-pr.yml:pull_request');
  const mqSplit = metrics.workflows.find((w) => w.workflow === 'ci-pr.yml:merge_group');

  assert.equal(overall.runs, 2);
  assert.equal(prSplit.runs, 1);
  assert.equal(prSplit.durationMin.p50, 2);
  assert.equal(mqSplit.runs, 1);
  assert.equal(mqSplit.durationMin.p50, 8);
  assert.equal(mqSplit.failureRate, 1);
  // ci.yml must not get split entries
  assert.equal(metrics.workflows.find((w) => w.workflow === 'ci.yml:push'), undefined);
});

test('collectTelemetry collects cacheUsage and gracefully returns null on 403', async () => {
  const okGh = {
    async json(path) {
      if (path.includes('/workflows/')) return { workflow_runs: [makeRun({ id: 1 })] };
      if (path.includes('/runs/1/jobs')) return { total_count: 1, jobs: [makeJob({ id: 10 })] };
      if (path.endsWith('/actions/cache/usage')) {
        return { active_caches_size_in_bytes: 5 * 1024 ** 3 + 512 * 1024 ** 2, active_caches_count: 42 };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };
  const okReport = await collectTelemetry({ gh: okGh, repo: 'o/r', workflows: ['ci-pr.yml'], limit: 5 });
  assert.deepEqual(okReport.cacheUsage, {
    bytes: 5 * 1024 ** 3 + 512 * 1024 ** 2,
    gb: 5.5,
    count: 42,
  });

  const deniedGh = {
    async json(path) {
      if (path.includes('/workflows/')) return { workflow_runs: [] };
      if (path.endsWith('/actions/cache/usage')) {
        throw new Error('GitHub API GET repos/o/r/actions/cache/usage failed: HTTP 403 Resource not accessible');
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };
  const deniedReport = await collectTelemetry({ gh: deniedGh, repo: 'o/r', workflows: ['ci-pr.yml'], limit: 5 });
  assert.equal(deniedReport.cacheUsage, null);
});

test('evaluateSlo produces kb.ci-slo-snapshot/v1 with GREEN/WARN/BREACH/NO_DATA and CLI writes --slo-out', () => {
  const runs = [
    { ...makeRun({ id: 1, workflowFile: 'ci-pr.yml', head_sha: 'pr1', conclusion: 'success' }), event: 'pull_request' },
    { ...makeRun({ id: 2, workflowFile: 'ci-pr.yml', head_sha: 'mq1', conclusion: 'success' }), event: 'merge_group' },
    { ...makeRun({ id: 3, workflowFile: 'ci.yml', name: 'CI', head_sha: 'm1', conclusion: 'success' }), event: 'push' },
  ];
  const jobsByRun = new Map([
    [1, [makeJob({ id: 11, name: 'Build', startMin: 1, endMin: 3, conclusion: 'success' })]], // 2m (<=3 target -> GREEN)
    [2, [makeJob({ id: 12, name: 'Build', startMin: 1, endMin: 10, conclusion: 'success' })]], // 9m (warn=7, breach=10 -> WARN)
    [3, [makeJob({ id: 13, name: 'Build', startMin: 1, endMin: 20, conclusion: 'success' })]], // 19m (>=16 breach -> BREACH)
  ]);
  const report = {
    schemaVersion: 1,
    generatedAt: '2026-12-20T12:00:00Z',
    repo: 'o/r',
    limit: 5,
    cacheUsage: { bytes: 8 * 1024 ** 3, gb: 8.5, count: 120 },
    metrics: aggregateWorkflowMetrics(runs, jobsByRun),
  };
  const sloContract = JSON.parse(readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'ci-slo.json'), 'utf8'));
  const snapshot = evaluateSlo(report, sloContract);

  assert.equal(snapshot.schemaVersion, 'kb.ci-slo-snapshot/v1');
  const byId = new Map(snapshot.metrics.map((m) => [m.id, m]));
  assert.equal(byId.get('pr_small_p50_min').status, 'GREEN');
  assert.equal(byId.get('mq_p50_min').status, 'WARN');
  assert.equal(byId.get('master_p50_min').status, 'BREACH');
  assert.equal(byId.get('cache_usage_gb').status, 'BREACH');
  assert.equal(byId.get('mq_first_pass_rate_pct').status, 'GREEN');
  assert.equal(byId.get('pr_tooling_p95_min').status, 'NO_DATA');
  assert.equal(byId.get('expired_quarantine_entries').status, 'NO_DATA');

  const md = formatMetricsMarkdown(report, [], snapshot);
  assert.match(md, /### SLO Status/);
  assert.match(md, /Actions cache usage \| 8\.5 GB \(120 caches\)/);
  assert.match(md, /🟢 GREEN/);
  assert.match(md, /🟡 WARN/);
  assert.match(md, /🔴 BREACH/);
  assert.match(md, /⚪ NO_DATA/);

  const dir = mkdtempSync(join(tmpdir(), 'ci-job-metrics-slo-'));
  try {
    const inputPath = join(dir, 'report.json');
    const sloOutPath = join(dir, 'slo-snapshot.json');
    const sloPath = join(fileURLToPath(new URL('.', import.meta.url)), 'ci-slo.json');
    writeFileSync(inputPath, JSON.stringify(report));
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT_PATH, 'report', '--input', inputPath, '--slo', sloPath, '--slo-out', sloOutPath, '--format', 'json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(stdout);
    const written = JSON.parse(readFileSync(sloOutPath, 'utf8'));
    assert.equal(written.schemaVersion, 'kb.ci-slo-snapshot/v1');
    assert.deepEqual(parsed.slo, written);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createGitHubClient retries transient 5xx/429 responses and fails fast on 404', async () => {
  // 1. 502 -> 502 -> 200 succeeds after 3 attempts with exponential backoff
  const sleeps502 = [];
  let calls502 = 0;
  const client502 = createGitHubClient(
    { GITHUB_TOKEN: 'tok' },
    {
      maxAttempts: 4,
      baseDelayMs: 100,
      sleepImpl: async (ms) => sleeps502.push(ms),
      fetchImpl: async () => {
        calls502 += 1;
        if (calls502 < 3) {
          return { ok: false, status: 502, headers: new Headers(), text: async () => 'Bad Gateway' };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
  );
  assert.deepEqual(await client502.json('repos/o/r/actions/runs'), { ok: true });
  assert.equal(calls502, 3);
  assert.deepEqual(sleeps502, [100, 200]);

  // 2. 429 with Retry-After: 2 sleeps 2000ms and succeeds
  const sleeps429 = [];
  let calls429 = 0;
  const client429 = createGitHubClient(
    { GITHUB_TOKEN: 'tok' },
    {
      maxAttempts: 3,
      baseDelayMs: 100,
      sleepImpl: async (ms) => sleeps429.push(ms),
      fetchImpl: async () => {
        calls429 += 1;
        if (calls429 === 1) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '2' }),
            text: async () => 'rate limited',
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: 'retry-after' }) };
      },
    },
  );
  assert.deepEqual(await client429.json('repos/o/r/actions/runs'), { ok: 'retry-after' });
  assert.equal(calls429, 2);
  assert.deepEqual(sleeps429, [2000]);

  // 3. 404 fails immediately on attempt 1 without sleeping
  const sleeps404 = [];
  let calls404 = 0;
  const client404 = createGitHubClient(
    { GITHUB_TOKEN: 'tok' },
    {
      maxAttempts: 4,
      baseDelayMs: 100,
      sleepImpl: async (ms) => sleeps404.push(ms),
      fetchImpl: async () => {
        calls404 += 1;
        return { ok: false, status: 404, headers: new Headers(), text: async () => 'Not Found' };
      },
    },
  );
  await assert.rejects(() => client404.json('repos/o/r/missing'), /HTTP 404/);
  assert.equal(calls404, 1);
  assert.deepEqual(sleeps404, []);

  // 4. Persistent 502 exhausts maxAttempts and throws with HTTP 502
  const sleepsExhaust = [];
  let callsExhaust = 0;
  const clientExhaust = createGitHubClient(
    { GITHUB_TOKEN: 'tok' },
    {
      maxAttempts: 3,
      baseDelayMs: 50,
      sleepImpl: async (ms) => sleepsExhaust.push(ms),
      fetchImpl: async () => {
        callsExhaust += 1;
        return { ok: false, status: 502, headers: new Headers(), text: async () => 'Server Error' };
      },
    },
  );
  await assert.rejects(() => clientExhaust.json('repos/o/r/broken'), /HTTP 502/);
  assert.equal(callsExhaust, 3);
  assert.deepEqual(sleepsExhaust, [50, 100]);
});
