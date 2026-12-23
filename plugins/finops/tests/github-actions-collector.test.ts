import { describe, expect, it } from 'vitest';
import { GithubActionsRepoConfigSchema } from '../src/contracts/config.js';
import { collectGithubActionsSnapshot } from '../src/core/github-actions-collector.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('github-actions-collector', () => {
  const repoCfg = GithubActionsRepoConfigSchema.parse({
    id: 'kb-labs',
    repo: 'kb-labs-team/kb-labs',
    tokenEnv: 'KB_FINOPS_TEST_GH_TOKEN',
    windowDays: 7,
    maxRunsPerRepo: 20,
  });

  // case: S-405.3
  it('returns honest missing_token status without faking zeros or hitting the network', async () => {
    let called = false;
    const snap = await collectGithubActionsSnapshot(repoCfg, {
      env: {},
      fetchFn: async () => {
        called = true;
        return jsonResponse({});
      },
    });
    expect(called).toBe(false);
    expect(snap.sourceStatus.status).toBe('missing_token');
    expect(snap.runsAnalyzed).toBe(0);
    expect(snap.cacheUsageBytes).toBeNull();
  });

  // case: S-405.3
  it('computes 1x/2x/10x billable minutes, wasted share, red cron streak, and cache bytes', async () => {
    const now = new Date('2026-12-23T12:00:00Z');
    const runs = [
      {
        id: 1,
        name: 'CI (PR)',
        path: '.github/workflows/ci-pr.yml',
        event: 'pull_request',
        conclusion: 'success',
        created_at: '2026-12-22T10:00:00Z',
        updated_at: '2026-12-22T10:10:00Z',
      },
      {
        id: 2,
        name: 'Nightly',
        path: '.github/workflows/nightly.yml',
        event: 'schedule',
        conclusion: 'failure',
        created_at: '2026-12-22T21:00:00Z',
        updated_at: '2026-12-22T21:05:00Z',
      },
      {
        id: 3,
        name: 'Nightly',
        path: '.github/workflows/nightly.yml',
        event: 'schedule',
        conclusion: 'failure',
        created_at: '2026-12-21T21:00:00Z',
        updated_at: '2026-12-21T21:05:00Z',
      },
      {
        id: 4,
        name: 'Nightly',
        path: '.github/workflows/nightly.yml',
        event: 'schedule',
        conclusion: 'failure',
        created_at: '2026-12-20T21:00:00Z',
        updated_at: '2026-12-20T21:05:00Z',
      },
    ];

    const jobsByRun: Record<number, unknown[]> = {
      1: [
        {
          name: 'build',
          conclusion: 'success',
          labels: ['ubuntu-latest'],
          started_at: '2026-12-22T10:00:00Z',
          completed_at: '2026-12-22T10:09:10Z', // ceil 10m * 1x = 10
        },
        {
          name: 'win-smoke',
          conclusion: 'success',
          labels: ['windows-latest'],
          started_at: '2026-12-22T10:00:00Z',
          completed_at: '2026-12-22T10:02:00Z', // 2m * 2x = 4
        },
      ],
      2: [
        {
          name: 'macos-live',
          conclusion: 'failure',
          labels: ['macos-latest'],
          started_at: '2026-12-22T21:00:00Z',
          completed_at: '2026-12-22T21:03:00Z', // 3m * 10x = 30 wasted
        },
      ],
      3: [
        {
          name: 'linux-nightly',
          conclusion: 'failure',
          labels: ['ubuntu-latest'],
          started_at: '2026-12-21T21:00:00Z',
          completed_at: '2026-12-21T21:06:00Z', // 6m * 1x = 6 wasted
        },
      ],
      4: [
        {
          name: 'linux-nightly',
          conclusion: 'failure',
          labels: ['ubuntu-latest'],
          started_at: '2026-12-20T21:00:00Z',
          completed_at: '2026-12-20T21:10:00Z', // 10m * 1x = 10 wasted
        },
      ],
    };

    const snap = await collectGithubActionsSnapshot(repoCfg, {
      env: { KB_FINOPS_TEST_GH_TOKEN: 'ghp_test_token' },
      now,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('/actions/runs?')) return jsonResponse({ workflow_runs: runs });
        if (url.includes('/actions/cache/usage')) {
          return jsonResponse({ active_caches_size_in_bytes: 5_000_000_000 });
        }
        const match = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
        if (match) return jsonResponse({ jobs: jobsByRun[Number(match[1])] ?? [] });
        return jsonResponse({}, 404);
      },
    });

    expect(snap.sourceStatus.status).toBe('ok');
    expect(snap.runsAnalyzed).toBe(4);
    expect(snap.jobsAnalyzed).toBe(5);
    expect(snap.totalBillableMinutes).toBe(60); // 10 + 4 + 30 + 6 + 10
    expect(snap.wastedBillableMinutes).toBe(46); // 30 + 6 + 10
    expect(snap.wastedSharePct).toBe(76.67);
    expect(snap.macosSharePct).toBe(50);
    expect(snap.cacheUsageBytes).toBe(5_000_000_000);
    expect(snap.workflows[0]?.workflow).toBe('nightly.yml');
    expect(snap.workflows[0]?.consecutiveScheduledFailures).toBe(3);
    expect(snap.topJobs[0]?.name).toBe('macos-live');
  });

  // case: S-405.3
  it('captures HTTP errors honestly instead of throwing or inventing zeros', async () => {
    const snap = await collectGithubActionsSnapshot(repoCfg, {
      env: { KB_FINOPS_TEST_GH_TOKEN: 'ghp_test_token' },
      fetchFn: async () => jsonResponse({ message: 'rate limited' }, 429),
    });
    expect(snap.sourceStatus.status).toBe('error');
    expect(snap.sourceStatus.message).toContain('HTTP 429');
  });
});
