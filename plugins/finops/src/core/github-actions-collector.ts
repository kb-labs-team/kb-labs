import type {
  CiJobSummary,
  CiOsBreakdown,
  CiRepoSnapshot,
  CiWorkflowSummary,
  GithubActionsRepoConfig,
} from '../contracts/index.js';

export const RUNNER_MULTIPLIERS = Object.freeze({
  linux: 1,
  windows: 2,
  macos: 10,
});

const MINUTE = 60_000;
const DAY = 86_400_000;
const CONCURRENCY = 4;

interface GhRun {
  id: number;
  name?: string;
  path?: string;
  event?: string;
  conclusion?: string | null;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
}

interface GhJob {
  name: string;
  conclusion?: string | null;
  labels?: string[];
  runner_name?: string;
  started_at?: string;
  completed_at?: string;
}

interface GhRunsResponse {
  workflow_runs?: GhRun[];
}

interface GhJobsResponse {
  jobs?: GhJob[];
}

interface GhCacheUsageResponse {
  active_caches_size_in_bytes?: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

export function detectRunnerOs(job: Pick<GhJob, 'labels' | 'runner_name'>): 'linux' | 'windows' | 'macos' {
  const labels = (job.labels ?? []).map((label) => String(label).toLowerCase());
  if (labels.some((label) => label.includes('macos') || label.includes('darwin'))) return 'macos';
  if (labels.some((label) => label.includes('windows') || label.startsWith('win'))) return 'windows';
  if (labels.some((label) => label.includes('ubuntu') || label.includes('linux'))) return 'linux';
  const name = String(job.runner_name ?? '').toLowerCase();
  if (name.includes('macos')) return 'macos';
  if (name.includes('windows')) return 'windows';
  return 'linux';
}

function isWastedConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

function workflowKey(run: GhRun): string {
  if (typeof run.path === 'string' && run.path.length > 0) {
    const parts = run.path.split('/');
    return parts[parts.length - 1] || run.path;
  }
  return run.name || 'unknown';
}

function emptyOsBreakdown(): CiOsBreakdown {
  return {
    linux: { jobs: 0, wallMinutes: 0, billableMinutes: 0, wastedBillableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.linux },
    windows: { jobs: 0, wallMinutes: 0, billableMinutes: 0, wastedBillableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.windows },
    macos: { jobs: 0, wallMinutes: 0, billableMinutes: 0, wastedBillableMinutes: 0, multiplier: RUNNER_MULTIPLIERS.macos },
  };
}

function emptySnapshot(repoCfg: GithubActionsRepoConfig, collectedAt: string, status: CiRepoSnapshot['sourceStatus']): CiRepoSnapshot {
  return {
    repoId: repoCfg.id,
    label: repoCfg.label ?? repoCfg.repo,
    repo: repoCfg.repo,
    windowDays: repoCfg.windowDays,
    collectedAt,
    sourceStatus: status,
    runsAnalyzed: 0,
    jobsAnalyzed: 0,
    totalWallMinutes: 0,
    totalBillableMinutes: 0,
    wastedWallMinutes: 0,
    wastedBillableMinutes: 0,
    wastedSharePct: 0,
    macosSharePct: 0,
    dailyRunnerHours: 0,
    cacheUsageBytes: null,
    byOs: emptyOsBreakdown(),
    workflows: [],
    topJobs: [],
  };
}

async function mapLimit<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, limit = CONCURRENCY): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export interface CollectGithubOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  now?: Date;
}

export async function collectGithubActionsSnapshot(
  repoCfg: GithubActionsRepoConfig,
  opts: CollectGithubOptions = {},
): Promise<CiRepoSnapshot> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? new Date();
  const collectedAt = now.toISOString();

  const token = env[repoCfg.tokenEnv] || env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!token) {
    return emptySnapshot(repoCfg, collectedAt, {
      status: 'missing_token',
      message: `Missing GitHub token in env ${repoCfg.tokenEnv} (or GITHUB_TOKEN/GH_TOKEN).`,
      checkedAt: collectedAt,
    });
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kb-labs-finops',
  };
  const apiBase = 'https://api.github.com';

  const getJson = async <T>(apiPath: string): Promise<T> => {
    const res = await fetchFn(`${apiBase}/${apiPath.replace(/^\/+/, '')}`, { headers });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub API ${apiPath} returned HTTP ${res.status}: ${text.slice(0, 160)}`);
    }
    return (await res.json()) as T;
  };

  try {
    const cutoffMs = now.getTime() - repoCfg.windowDays * DAY;
    const perPage = Math.min(100, repoCfg.maxRunsPerRepo);
    const runsResp = await getJson<GhRunsResponse>(
      `repos/${repoCfg.repo}/actions/runs?status=completed&per_page=${perPage}`,
    );
    const workflowFilter = repoCfg.workflows.length > 0 ? new Set(repoCfg.workflows) : null;
    const runs = (runsResp.workflow_runs ?? [])
      .filter((run) => {
        const ts = Date.parse(run.updated_at ?? run.created_at ?? '');
        if (!Number.isNaN(ts) && ts < cutoffMs) return false;
        if (workflowFilter && !workflowFilter.has(workflowKey(run))) return false;
        return true;
      })
      .slice(0, repoCfg.maxRunsPerRepo);

    const jobsByRun = await mapLimit(runs, async (run) => {
      const data = await getJson<GhJobsResponse>(`repos/${repoCfg.repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      return { run, jobs: data.jobs ?? [] };
    });

    let cacheUsageBytes: number | null = null;
    try {
      const cacheResp = await getJson<GhCacheUsageResponse>(`repos/${repoCfg.repo}/actions/cache/usage`);
      if (typeof cacheResp.active_caches_size_in_bytes === 'number') {
        cacheUsageBytes = cacheResp.active_caches_size_in_bytes;
      }
    } catch {
      cacheUsageBytes = null;
    }

    const byOs = emptyOsBreakdown();
    const workflowMap = new Map<string, {
      workflow: string;
      name: string;
      runs: number;
      successRuns: number;
      failedRuns: number;
      cancelledRuns: number;
      wallMinutes: number;
      billableMinutes: number;
      wastedBillableMinutes: number;
      macosBillableMinutes: number;
      scheduledRuns: Array<{ ts: number; failed: boolean }>;
    }>();
    const jobMap = new Map<string, {
      workflow: string;
      name: string;
      os: 'linux' | 'windows' | 'macos';
      runs: number;
      failedRuns: number;
      wallMinutes: number;
      billableMinutes: number;
      wastedBillableMinutes: number;
    }>();

    let totalWallMinutes = 0;
    let totalBillableMinutes = 0;
    let wastedWallMinutes = 0;
    let wastedBillableMinutes = 0;
    let jobsAnalyzed = 0;

    for (const { run, jobs } of jobsByRun) {
      const wfKey = workflowKey(run);
      const wf = workflowMap.get(wfKey) ?? {
        workflow: wfKey,
        name: run.name || wfKey,
        runs: 0,
        successRuns: 0,
        failedRuns: 0,
        cancelledRuns: 0,
        wallMinutes: 0,
        billableMinutes: 0,
        wastedBillableMinutes: 0,
        macosBillableMinutes: 0,
        scheduledRuns: [],
      };
      wf.runs += 1;
      if (run.conclusion === 'success') wf.successRuns += 1;
      else if (run.conclusion === 'cancelled') wf.cancelledRuns += 1;
      else if (run.conclusion === 'failure' || run.conclusion === 'timed_out') wf.failedRuns += 1;

      if (run.event === 'schedule') {
        const ts = Date.parse(run.updated_at ?? run.created_at ?? '') || 0;
        wf.scheduledRuns.push({
          ts,
          failed: run.conclusion === 'failure' || run.conclusion === 'timed_out',
        });
      }

      for (const job of jobs) {
        if (job.conclusion === 'skipped') continue;
        const start = Date.parse(job.started_at ?? '');
        const end = Date.parse(job.completed_at ?? '');
        if (Number.isNaN(start) || Number.isNaN(end) || end < start) continue;
        const durationMs = end - start;
        const os = detectRunnerOs(job);
        const wallMin = durationMs / MINUTE;
        const rawBilledMin = durationMs === 0 ? 0 : Math.ceil(durationMs / MINUTE);
        const billableMin = rawBilledMin * RUNNER_MULTIPLIERS[os];
        const wasted = isWastedConclusion(job.conclusion) || isWastedConclusion(run.conclusion);

        jobsAnalyzed += 1;
        totalWallMinutes += wallMin;
        totalBillableMinutes += billableMin;
        if (wasted) {
          wastedWallMinutes += wallMin;
          wastedBillableMinutes += billableMin;
        }

        const bucket = byOs[os];
        bucket.jobs += 1;
        bucket.wallMinutes += wallMin;
        bucket.billableMinutes += billableMin;
        if (wasted) bucket.wastedBillableMinutes += billableMin;

        wf.wallMinutes += wallMin;
        wf.billableMinutes += billableMin;
        if (wasted) wf.wastedBillableMinutes += billableMin;
        if (os === 'macos') wf.macosBillableMinutes += billableMin;

        const jobKey = `${wfKey}::${job.name}`;
        const jb = jobMap.get(jobKey) ?? {
          workflow: wfKey,
          name: job.name,
          os,
          runs: 0,
          failedRuns: 0,
          wallMinutes: 0,
          billableMinutes: 0,
          wastedBillableMinutes: 0,
        };
        jb.runs += 1;
        if (wasted) jb.failedRuns += 1;
        jb.wallMinutes += wallMin;
        jb.billableMinutes += billableMin;
        if (wasted) jb.wastedBillableMinutes += billableMin;
        jobMap.set(jobKey, jb);
      }

      workflowMap.set(wfKey, wf);
    }

    for (const bucket of Object.values(byOs)) {
      bucket.wallMinutes = round2(bucket.wallMinutes);
    }

    const workflows: CiWorkflowSummary[] = [...workflowMap.values()]
      .map((wf) => {
        const sortedScheduled = [...wf.scheduledRuns].sort((a, b) => b.ts - a.ts);
        let consecutiveScheduledFailures = 0;
        for (const entry of sortedScheduled) {
          if (entry.failed) consecutiveScheduledFailures += 1;
          else break;
        }
        return {
          workflow: wf.workflow,
          name: wf.name,
          runs: wf.runs,
          successRuns: wf.successRuns,
          failedRuns: wf.failedRuns,
          cancelledRuns: wf.cancelledRuns,
          wallMinutes: round2(wf.wallMinutes),
          billableMinutes: wf.billableMinutes,
          wastedBillableMinutes: wf.wastedBillableMinutes,
          macosSharePct: wf.billableMinutes > 0 ? round2((wf.macosBillableMinutes / wf.billableMinutes) * 100) : 0,
          consecutiveScheduledFailures,
        };
      })
      .sort((a, b) => b.billableMinutes - a.billableMinutes);

    const topJobs: CiJobSummary[] = [...jobMap.values()]
      .map((jb) => ({
        workflow: jb.workflow,
        name: jb.name,
        os: jb.os,
        runs: jb.runs,
        failedRuns: jb.failedRuns,
        avgDurationMin: jb.runs > 0 ? round2(jb.wallMinutes / jb.runs) : 0,
        billableMinutes: jb.billableMinutes,
        wastedBillableMinutes: jb.wastedBillableMinutes,
      }))
      .sort((a, b) => b.billableMinutes - a.billableMinutes)
      .slice(0, 10);

    const wastedSharePct = totalBillableMinutes > 0 ? round2((wastedBillableMinutes / totalBillableMinutes) * 100) : 0;
    const macosSharePct = totalBillableMinutes > 0 ? round2((byOs.macos.billableMinutes / totalBillableMinutes) * 100) : 0;
    const dailyRunnerHours = round2(totalBillableMinutes / 60 / repoCfg.windowDays);

    return {
      repoId: repoCfg.id,
      label: repoCfg.label ?? repoCfg.repo,
      repo: repoCfg.repo,
      windowDays: repoCfg.windowDays,
      collectedAt,
      sourceStatus: { status: 'ok', checkedAt: collectedAt },
      runsAnalyzed: runs.length,
      jobsAnalyzed,
      totalWallMinutes: round2(totalWallMinutes),
      totalBillableMinutes,
      wastedWallMinutes: round2(wastedWallMinutes),
      wastedBillableMinutes,
      wastedSharePct,
      macosSharePct,
      dailyRunnerHours,
      cacheUsageBytes,
      byOs,
      workflows,
      topJobs,
    };
  } catch (err) {
    return emptySnapshot(repoCfg, collectedAt, {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
      checkedAt: collectedAt,
    });
  }
}
