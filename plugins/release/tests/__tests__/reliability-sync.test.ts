import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createInMemoryReleaseDb } from './helpers/in-memory-db.js';
import {
  GITHUB_SYNC_CONCURRENCY,
  discoverGitHubWorkflows,
  parseGitHubRepoFromRemoteUrl,
  resolveReliabilityRepo,
  syncReleaseReliability,
} from '../../src/core/reliability-sync.js';
import { saveReleaseSettingsOverrides } from '../../src/core/settings-store.js';
import { listReliabilityLedger } from '../../src/core/reliability-db.js';
import { computeReliabilityAnalytics } from '../../src/core/reliability-analytics.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-rel-sync-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe('reliability-sync (S-461.2, S-461.4)', () => {
  // case: S-461.4
  it('parses generic GitHub owner/repo URLs without hardcoded defaults', async () => {
    expect(parseGitHubRepoFromRemoteUrl('git@github.com:acme/widget-app.git')).toBe('acme/widget-app');
    expect(parseGitHubRepoFromRemoteUrl('https://github.com/acme/widget-app.git')).toBe('acme/widget-app');
    expect(parseGitHubRepoFromRemoteUrl('https://github.com/acme/widget-app')).toBe('acme/widget-app');
    expect(parseGitHubRepoFromRemoteUrl('https://gitlab.example.com/org/repo.git')).toBeNull();

    const detected = await resolveReliabilityRepo({
      repoRoot: '/tmp/nonexistent',
      config: { repository: 'org-from-config/my-app' },
    });
    expect(detected).toBe('org-from-config/my-app');

    const fromRemote = await resolveReliabilityRepo({
      repoRoot: '/tmp/nonexistent',
      config: {},
      execGit: async () => 'git@github.com:foreign-org/foreign-repo.git\n',
    });
    expect(fromRemote).toBe('foreign-org/foreign-repo');

    const none = await resolveReliabilityRepo({
      repoRoot: '/tmp/nonexistent',
      config: {},
      execGit: async () => {
        throw new Error('no origin');
      },
    });
    expect(none).toBeNull();
  });

  // case: S-461.4
  it('ingests local history/trains and GitHub Actions attempts with X-GitHub-Api-Version: 2026-03-10', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();

    // Seed local history report with secret that must be redacted
    const histDir = join(repoRoot, '.kb/release/history/root/rel-001');
    mkdirSync(histDir, { recursive: true });
    const fakeNpm = `npm_${'1'.repeat(24)}`;
    writeFileSync(
      join(histDir, 'report.json'),
      JSON.stringify({
        ts: '2026-12-26T09:00:00.000Z',
        scope: 'root',
        stage: 'publishing',
        plan: { channel: 'canary' },
        result: {
          ok: false,
          version: '2.0.0-canary.1',
          timingMs: 42_000,
          errors: [`Publish failed with ${fakeNpm}`],
        },
      }),
    );

    // Seed local train with rollback receipt
    const trainDir = join(repoRoot, '.kb/release/trains/train-abc');
    mkdirSync(join(trainDir, 'rollbacks'), { recursive: true });
    writeFileSync(
      join(trainDir, 'manifest.json'),
      JSON.stringify({
        schema: 'kb.release-train/1',
        trainId: 'train-abc',
        channel: 'stable',
        version: '2.0.0',
        commit: 'a'.repeat(40),
        state: 'rolled-back',
        createdAt: '2026-12-25T10:00:00.000Z',
        updatedAt: '2026-12-25T10:20:00.000Z',
      }),
    );
    writeFileSync(
      join(trainDir, 'rollbacks/rb-1.json'),
      JSON.stringify({
        schema: 'kb.release-train-rollback/1',
        receiptId: 'rb-1',
        trainId: 'train-abc',
        reason: 'Smoke regression',
        requestedBy: 'ops@acme.test',
        rolledBackAt: '2026-12-25T10:20:00.000Z',
        state: 'rolled-back',
      }),
    );

    const seenHeaders: Array<string | null> = [];
    const seenUrls: string[] = [];

    const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get('X-GitHub-Api-Version'));

      if (urlStr.includes('/actions/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 777001,
                name: 'Publish npm packages',
                path: '.github/workflows/publish-npm.yml',
                status: 'completed',
                conclusion: 'success',
                run_attempt: 2,
                head_sha: 'b'.repeat(40),
                display_title: 'publish v2.0.0-canary.2',
                html_url: 'https://github.com/acme/demo/actions/runs/777001',
                created_at: '2026-12-26T10:00:00.000Z',
                run_started_at: '2026-12-26T10:07:00.000Z',
                updated_at: '2026-12-26T10:12:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/actions/runs/777001/attempts/1')) {
        return new Response(
          JSON.stringify({
            id: 777001,
            run_attempt: 1,
            status: 'completed',
            conclusion: 'failure',
            html_url: 'https://github.com/acme/demo/actions/runs/777001/attempts/1',
            created_at: '2026-12-26T10:00:00.000Z',
            run_started_at: '2026-12-26T10:00:05.000Z',
            updated_at: '2026-12-26T10:05:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/actions/runs/777001/attempts/1/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Publish npm packages',
                status: 'completed',
                conclusion: 'failure',
                steps: [],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('not found', { status: 404 });
    };

    const result = await syncReleaseReliability(
      {
        repo: 'acme/demo',
        limit: 60,
        fetchFn: mockFetch,
        now: new Date('2026-12-27T12:00:00.000Z'),
        config: {
          reliability: {
            workflowMappings: [
              { workflow: 'publish-npm.yml', operation: 'publish', track: 'npm' },
            ],
          },
        },
      },
      { repoRoot, db },
    );

    expect(result.storageStatus).toBe('available');
    expect(result.healthState).not.toBe('degraded');
    expect(seenUrls.some((u) => u.includes('/repos/acme/demo/actions/runs?'))).toBe(true);
    expect(seenUrls.some((u) => u.endsWith('/actions/runs/777001/attempts'))).toBe(false);
    expect(seenUrls.some((u) => u.endsWith('/actions/runs/777001/attempts/1'))).toBe(true);
    expect(seenUrls.some((u) => u.endsWith('/actions/runs/777001/attempts/1/jobs?per_page=100'))).toBe(true);
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((h) => h === '2026-03-10')).toBe(true);

    const ledger = await listReliabilityLedger({ repoRoot, db });
    expect(ledger.executions.length).toBeGreaterThanOrEqual(3);

    const ghExec = ledger.executions.find((e) => e.externalRunId === '777001');
    expect(ghExec).toMatchObject({
      operation: 'publish',
      track: 'npm',
      attemptCount: 2,
      firstAttemptOutcome: 'failure',
      finalOutcome: 'success',
      recoveredOnRetry: true,
      failureClass: 'ci-infrastructure',
      failureSummary: 'Publish npm packages (0 steps — runner starvation)',
    });

    const ghAttempts = ledger.attempts.filter((a) => a.externalRunId === '777001');
    expect(ghAttempts).toHaveLength(2);
    expect(ghAttempts.map((a) => a.outcome)).toEqual(['failure', 'success']);
    expect(ghAttempts[0]).toMatchObject({
      attempt: 1,
      failureClass: 'ci-infrastructure',
      failureRule: 'zero-step-runner-starvation',
      failureSummary: 'Publish npm packages (0 steps — runner starvation)',
    });

    const analytics = computeReliabilityAnalytics({
      storageStatus: 'available',
      window: '30d',
      executions: ledger.executions.filter((e) => e.externalRunId === '777001'),
      attempts: ghAttempts,
      events: ledger.events.filter((e) => e.externalRunId === '777001'),
      lastSyncedAt: '2026-12-27T12:00:00.000Z',
      now: new Date('2026-12-27T12:00:00.000Z'),
    });
    expect(analytics.metrics?.firstPassSuccessRate).toEqual({
      value: 0,
      numerator: 0,
      denominator: 1,
    });
    expect(analytics.metrics?.effectiveSuccessRate).toEqual({
      value: 1,
      numerator: 1,
      denominator: 1,
    });
    expect(analytics.metrics?.retryRecoveryRate).toEqual({
      value: 1,
      numerator: 1,
      denominator: 1,
    });

    const localFail = ledger.executions.find((e) => e.externalRunId === 'rel-001');
    expect(localFail?.failureSummary).not.toContain(fakeNpm);
    expect(localFail?.failureSummary).toContain('[REDACTED]');

    const rollbackExec = ledger.executions.find((e) => e.externalRunId === 'train-abc');
    expect(rollbackExec?.isRollback).toBe(true);
  });

  // case: S-461.4
  it('discovers release workflows across pages and ingests per-workflow runs even when repo-wide runs are CI noise', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const requestedUrls: string[] = [];

    const page1Workflows = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
      name: `CI Check ${i}`,
      path: `.github/workflows/ci-${i}.yml`,
      state: 'active',
    }));
    const page2Workflows = [
      {
        id: 2001,
        name: 'Publish Packages',
        path: '.github/workflows/publish-packages.yml',
        state: 'active',
      },
      {
        id: 2002,
        name: 'Promote Stable Channel',
        path: '.github/workflows/promote-stable.yml',
        state: 'active',
      },
    ];

    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);

      if (urlStr.endsWith('/repos/acme/busy-mono/actions/workflows?per_page=100')) {
        return new Response(
          JSON.stringify({ total_count: 102, workflows: page1Workflows }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/busy-mono/actions/workflows?per_page=100&page=2')) {
        return new Response(
          JSON.stringify({ total_count: 102, workflows: page2Workflows }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.includes('/repos/acme/busy-mono/actions/workflows/2001/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 900101,
                name: 'Publish Packages',
                path: '.github/workflows/publish-packages.yml',
                status: 'completed',
                conclusion: 'success',
                run_attempt: 1,
                display_title: 'publish v3.1.0-canary.4',
                created_at: '2026-12-27T08:00:00.000Z',
                run_started_at: '2026-12-27T08:00:05.000Z',
                updated_at: '2026-12-27T08:03:00.000Z',
              },
              {
                id: 900999,
                name: 'Publish Packages',
                path: '.github/workflows/publish-packages.yml',
                status: 'completed',
                conclusion: 'failure',
                run_attempt: 1,
                display_title: 'publish v3.1.0-canary.3',
                created_at: '2026-12-26T08:00:00.000Z',
                run_started_at: '2026-12-26T08:00:05.000Z',
                updated_at: '2026-12-26T08:02:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/busy-mono/actions/runs/900999/attempts/1/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Publish Packages',
                status: 'completed',
                conclusion: 'failure',
                steps: [
                  { name: 'Checkout', conclusion: 'success' },
                  { name: 'Verify provenance SHA', conclusion: 'failure' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.includes('/repos/acme/busy-mono/actions/workflows/2002/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 900202,
                name: 'Promote Stable Channel',
                path: '.github/workflows/promote-stable.yml',
                status: 'completed',
                conclusion: 'success',
                run_attempt: 1,
                display_title: 'promote v3.0.0',
                created_at: '2026-12-27T09:00:00.000Z',
                run_started_at: '2026-12-27T09:00:05.000Z',
                updated_at: '2026-12-27T09:04:00.000Z',
              },
              // Duplicate run id from workflow 2001 should be deduplicated
              {
                id: 900101,
                name: 'Publish Packages',
                path: '.github/workflows/publish-packages.yml',
                status: 'completed',
                conclusion: 'success',
                run_attempt: 1,
                created_at: '2026-12-27T08:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // Simulate busy monorepo where repo-wide latest runs contain 0 release workflows
      if (urlStr.includes('/repos/acme/busy-mono/actions/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: Array.from({ length: 60 }, (_, i) => ({
              id: 500000 + i,
              name: `PR Lint ${i}`,
              path: '.github/workflows/pr-lint.yml',
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-12-27T11:00:00.000Z',
            })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('unexpected url', { status: 404 });
    };

    const result = await syncReleaseReliability(
      {
        repo: 'acme/busy-mono',
        limit: 2,
        fetchFn: mockFetch,
        now: new Date('2026-12-27T12:00:00.000Z'),
      },
      { repoRoot, db },
    );

    expect(result.storageStatus).toBe('available');
    expect(result.warnings).toEqual([]);
    // Must use per-workflow discovery and NOT fall back to repo-wide /actions/runs
    expect(requestedUrls.some((u) => u.includes('/actions/runs?'))).toBe(false);
    expect(requestedUrls.some((u) => u.endsWith('/actions/workflows?per_page=100'))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/actions/workflows?per_page=100&page=2'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/actions/workflows/2001/runs?per_page=5'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/actions/workflows/2002/runs?per_page=5'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/actions/workflows/1000/runs'))).toBe(false);

    // Deduped, sorted newest-first, and sliced to limit=2
    const ledger = await listReliabilityLedger({ repoRoot, db });
    expect(ledger.executions.map((e) => e.externalRunId)).toEqual(['900202', '900101']);
    expect(result.executionsSynced).toBe(2);
  });

  // case: S-461.4
  it('fetches job and failing step details on failed attempts to produce concise classified failure summaries', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const requestedUrls: string[] = [];

    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);

      if (urlStr.endsWith('/repos/acme/demo/actions/workflows?per_page=100')) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflows: [
              { id: 301, name: 'Release train', path: '.github/workflows/release-train.yml' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.includes('/repos/acme/demo/actions/workflows/301/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 888001,
                name: 'Release train',
                path: '.github/workflows/release-train.yml',
                status: 'completed',
                conclusion: 'failure',
                run_attempt: 1,
                display_title: 'release v4.0.0',
                created_at: '2026-12-27T10:00:00.000Z',
                run_started_at: '2026-12-27T10:00:05.000Z',
                updated_at: '2026-12-27T10:05:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/demo/actions/runs/888001/attempts/1/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Verify candidate',
                status: 'completed',
                conclusion: 'failure',
                steps: [
                  { name: 'Setup Node', conclusion: 'success' },
                  { name: 'Run smoke journey', conclusion: 'failure' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('not found', { status: 404 });
    };

    const result = await syncReleaseReliability(
      { repo: 'acme/demo', limit: 10, fetchFn: mockFetch, now: new Date('2026-12-27T12:00:00.000Z') },
      { repoRoot, db },
    );

    expect(result.warnings).toEqual([]);
    expect(requestedUrls.some((u) => u.endsWith('/actions/runs/888001/attempts/1/jobs?per_page=100'))).toBe(true);

    const ledger = await listReliabilityLedger({ repoRoot, db });
    const exec = ledger.executions.find((e) => e.externalRunId === '888001');
    expect(exec).toMatchObject({
      failureClass: 'test-harness',
      failureSummary: 'Verify candidate: Run smoke journey',
    });
  });

  // case: S-461.2
  it('reports degraded unavailable storage on sync when documentDatabase is absent', async () => {
    const repoRoot = makeTempRoot();
    const res = await syncReleaseReliability(
      { repo: 'acme/demo', fetchFn: async () => new Response('{}', { status: 200 }) },
      { repoRoot, db: null },
    );
    expect(res.storageStatus).toBe('unavailable');
    expect(res.healthState).toBe('degraded');
    expect(res.executionsSynced).toBe(0);
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  // case: S-462.2
  it('runs parallel direct-fetch requests with bounded concurrency, single token resolution, and per-attempt runUrl', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    saveReleaseSettingsOverrides(repoRoot, {
      repository: 'acme/parallel-repo',
      channels: {
        stableTag: 'latest',
        canaryTag: 'canary',
        requireApproval: true,
        requireSmokeBeforePromote: false,
      },
      reliability: {
        minSampleSize: 5,
        staleAfterHours: 24,
        maxSyncRuns: 10,
        maxJobDetailFetches: 20,
        cfrScope: 'production',
        eligibleRerunJobs: [],
        workflowMappings: [
          { workflow: 'release-', operation: 'publish', track: 'npm' },
        ],
      },
    });

    const prevToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test-bearer-token';
    let activeFetches = 0;
    let peakFetches = 0;
    const authHeaders: Array<string | null> = [];

    const workflows = Array.from({ length: 8 }, (_, idx) => ({
      id: 400 + idx,
      name: `Release Track ${idx}`,
      path: `.github/workflows/release-${idx}.yml`,
      state: 'active',
    }));

    const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
      activeFetches++;
      peakFetches = Math.max(peakFetches, activeFetches);
      authHeaders.push(new Headers(init?.headers).get('Authorization'));
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        const urlStr = String(url);
        if (urlStr.endsWith('/actions/workflows?per_page=100')) {
          return new Response(JSON.stringify({ total_count: workflows.length, workflows }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const wfMatch = /\/actions\/workflows\/(\d+)\/runs\?/.exec(urlStr);
        if (wfMatch) {
          const wfId = Number(wfMatch[1]);
          return new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 5000 + wfId,
                  name: `Release Track ${wfId - 400}`,
                  path: `.github/workflows/release-${wfId - 400}.yml`,
                  status: 'completed',
                  conclusion: 'success',
                  run_attempt: wfId === 400 ? 2 : 1,
                  html_url: `https://github.com/acme/parallel-repo/actions/runs/${5000 + wfId}`,
                  created_at: `2026-12-27T0${wfId - 400}:00:00.000Z`,
                  run_started_at: `2026-12-27T0${wfId - 400}:00:05.000Z`,
                  updated_at: `2026-12-27T0${wfId - 400}:02:00.000Z`,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (urlStr.endsWith('/actions/runs/5400/attempts/1')) {
          return new Response(
            JSON.stringify({
              id: 5400,
              run_attempt: 1,
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/acme/parallel-repo/actions/runs/5400',
              created_at: '2026-12-27T00:00:00.000Z',
              run_started_at: '2026-12-27T00:00:05.000Z',
              updated_at: '2026-12-27T00:01:00.000Z',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (urlStr.endsWith('/actions/runs/5400/attempts/1/jobs?per_page=100')) {
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      } finally {
        activeFetches--;
      }
    };

    try {
      const result = await syncReleaseReliability(
        { fetchFn: mockFetch, now: new Date('2026-12-27T12:00:00.000Z') },
        { repoRoot, db },
      );

      expect(result.repo).toBe('acme/parallel-repo');
      expect(result.executionsSynced).toBe(8);
      expect(GITHUB_SYNC_CONCURRENCY).toBe(6);
      expect(peakFetches).toBeGreaterThan(1);
      expect(peakFetches).toBeLessThanOrEqual(GITHUB_SYNC_CONCURRENCY);
      expect(authHeaders.every((h) => h === 'Bearer test-bearer-token')).toBe(true);

      const ledger = await listReliabilityLedger({ repoRoot, db });
      const attempts5400 = ledger.attempts
        .filter((a) => a.externalRunId === '5400')
        .sort((a, b) => a.attempt - b.attempt);
      expect(attempts5400.map((a) => a.runUrl)).toEqual([
        'https://github.com/acme/parallel-repo/actions/runs/5400/attempts/1',
        'https://github.com/acme/parallel-repo/actions/runs/5400/attempts/2',
      ]);
    } finally {
      if (prevToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = prevToken;
      }
    }
  });

  // case: S-462.1
  it('discovers all workflows and suggests operation, track, and channel', async () => {
    const discovered = await discoverGitHubWorkflows({
      repo: 'acme/demo',
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            total_count: 2,
            workflows: [
              {
                id: 1,
                name: 'Promote Stable Release',
                path: '.github/workflows/promote-stable.yml',
                state: 'active',
              },
              {
                id: 2,
                name: 'Publish Docker Images',
                path: '.github/workflows/docker-canary.yml',
                state: 'active',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    expect(discovered.repo).toBe('acme/demo');
    expect(discovered.workflows).toEqual([
      {
        id: 1,
        name: 'Promote Stable Release',
        path: '.github/workflows/promote-stable.yml',
        state: 'active',
        suggestedOperation: 'promote',
        suggestedTrack: 'other',
        suggestedChannel: 'stable',
      },
      {
        id: 2,
        name: 'Publish Docker Images',
        path: '.github/workflows/docker-canary.yml',
        state: 'active',
        suggestedOperation: 'publish',
        suggestedTrack: 'images',
        suggestedChannel: 'canary',
      },
    ]);
  });

  // case: S-462.2
  it('skips attempt and job detail HTTP fetches for completed cached runs while re-applying updated workflowMappings', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const requestedUrls: string[] = [];

    const makeFetch = () => async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);

      if (urlStr.endsWith('/repos/acme/cache-demo/actions/workflows?per_page=100')) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflows: [
              { id: 101, name: 'Publish Packages', path: '.github/workflows/publish-packages.yml', state: 'active' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.includes('/repos/acme/cache-demo/actions/workflows/101/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 600001,
                name: 'Publish Packages',
                path: '.github/workflows/publish-packages.yml',
                status: 'completed',
                conclusion: 'failure',
                run_attempt: 2,
                display_title: 'publish v5.0.0',
                html_url: 'https://github.com/acme/cache-demo/actions/runs/600001',
                created_at: '2026-12-27T08:00:00.000Z',
                run_started_at: '2026-12-27T08:05:00.000Z',
                updated_at: '2026-12-27T08:08:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/cache-demo/actions/runs/600001/attempts/1')) {
        return new Response(
          JSON.stringify({
            id: 600001,
            run_attempt: 1,
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-27T08:00:00.000Z',
            run_started_at: '2026-12-27T08:00:05.000Z',
            updated_at: '2026-12-27T08:03:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/cache-demo/actions/runs/600001/attempts/1/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Build packages',
                status: 'completed',
                conclusion: 'failure',
                steps: [{ name: 'Compile', conclusion: 'failure' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/cache-demo/actions/runs/600001/attempts/2/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Publish npm',
                status: 'completed',
                conclusion: 'failure',
                steps: [{ name: 'Push tarball', conclusion: 'failure' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('unexpected url', { status: 404 });
    };

    // Cold sync populates completed 2-attempt failed run
    const first = await syncReleaseReliability(
      {
        repo: 'acme/cache-demo',
        fetchFn: makeFetch(),
        now: new Date('2026-12-27T10:00:00.000Z'),
        config: {
          reliability: {
            workflowMappings: [
              { workflow: 'publish-packages.yml', operation: 'publish', track: 'npm', channel: 'canary' },
            ],
          },
        },
      },
      { repoRoot, db },
    );
    expect(first.ok).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/attempts/1'))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/attempts/1/jobs?per_page=100'))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/attempts/2/jobs?per_page=100'))).toBe(true);

    const beforeLedger = await listReliabilityLedger({ repoRoot, db });
    const beforeAttempts = beforeLedger.attempts.filter((a) => a.externalRunId === '600001');
    const beforeEvents = beforeLedger.events.filter((e) => e.externalRunId === '600001');
    expect(beforeAttempts).toHaveLength(2);
    expect(beforeEvents.length).toBeGreaterThanOrEqual(2);

    // Warm sync with updated workflowMappings must make zero /attempts/1 or /jobs calls
    requestedUrls.length = 0;
    const second = await syncReleaseReliability(
      {
        repo: 'acme/cache-demo',
        fetchFn: makeFetch(),
        now: new Date('2026-12-27T11:00:00.000Z'),
        config: {
          reliability: {
            workflowMappings: [
              { workflow: 'publish-packages.yml', operation: 'promote', track: 'platform', channel: 'stable' },
            ],
          },
        },
      },
      { repoRoot, db },
    );

    expect(second.ok).toBe(true);
    expect(second.warnings).toEqual([]);
    expect(requestedUrls.some((u) => u.includes('/attempts/1'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/jobs'))).toBe(false);

    const afterLedger = await listReliabilityLedger({ repoRoot, db });
    const exec = afterLedger.executions.find((e) => e.externalRunId === '600001');
    expect(exec).toMatchObject({
      operation: 'promote',
      track: 'platform',
      channel: 'stable',
      attemptCount: 2,
      finalOutcome: 'failure',
      syncedAt: '2026-12-27T11:00:00.000Z',
    });
    const afterAttempts = afterLedger.attempts.filter((a) => a.externalRunId === '600001');
    const afterEvents = afterLedger.events.filter((e) => e.externalRunId === '600001');
    expect(afterAttempts).toEqual(beforeAttempts);
    expect(afterEvents).toEqual(beforeEvents);
    expect(afterLedger.lastSyncedAt).toBe('2026-12-27T11:00:00.000Z');
  });

  // case: S-462.2
  it('fetches prior attempt and new attempt jobs when a cached completed run gets a new retry attempt', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    let currentAttempt = 1;
    const requestedUrls: string[] = [];

    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);

      if (urlStr.endsWith('/repos/acme/retry-demo/actions/workflows?per_page=100')) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflows: [
              { id: 202, name: 'Release train', path: '.github/workflows/release-train.yml', state: 'active' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.includes('/repos/acme/retry-demo/actions/workflows/202/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 700002,
                name: 'Release train',
                path: '.github/workflows/release-train.yml',
                status: 'completed',
                conclusion: 'failure',
                run_attempt: currentAttempt,
                display_title: 'release v6.0.0',
                html_url: 'https://github.com/acme/retry-demo/actions/runs/700002',
                created_at: '2026-12-27T09:00:00.000Z',
                run_started_at: currentAttempt === 1 ? '2026-12-27T09:00:05.000Z' : '2026-12-27T09:10:00.000Z',
                updated_at: currentAttempt === 1 ? '2026-12-27T09:04:00.000Z' : '2026-12-27T09:14:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/retry-demo/actions/runs/700002/attempts/1')) {
        return new Response(
          JSON.stringify({
            id: 700002,
            run_attempt: 1,
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-27T09:00:00.000Z',
            run_started_at: '2026-12-27T09:00:05.000Z',
            updated_at: '2026-12-27T09:04:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/retry-demo/actions/runs/700002/attempts/1/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Stage',
                status: 'completed',
                conclusion: 'failure',
                steps: [{ name: 'Upload artifact', conclusion: 'failure' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (urlStr.endsWith('/repos/acme/retry-demo/actions/runs/700002/attempts/2/jobs?per_page=100')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                name: 'Promote',
                status: 'completed',
                conclusion: 'failure',
                steps: [{ name: 'Verify smoke', conclusion: 'failure' }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('unexpected url', { status: 404 });
    };

    // First sync stores attempt 1 completed
    await syncReleaseReliability(
      { repo: 'acme/retry-demo', fetchFn: mockFetch, now: new Date('2026-12-27T09:05:00.000Z') },
      { repoRoot, db },
    );

    // GitHub now reports retry attempt 2
    currentAttempt = 2;
    requestedUrls.length = 0;
    const second = await syncReleaseReliability(
      { repo: 'acme/retry-demo', fetchFn: mockFetch, now: new Date('2026-12-27T09:20:00.000Z') },
      { repoRoot, db },
    );

    expect(second.ok).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/actions/runs/700002/attempts/1'))).toBe(true);
    expect(requestedUrls.some((u) => u.endsWith('/actions/runs/700002/attempts/2/jobs?per_page=100'))).toBe(true);

    const ledger = await listReliabilityLedger({ repoRoot, db });
    const exec = ledger.executions.find((e) => e.externalRunId === '700002');
    expect(exec?.attemptCount).toBe(2);
    const attempts = ledger.attempts
      .filter((a) => a.externalRunId === '700002')
      .sort((a, b) => a.attempt - b.attempt);
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2]);
  });

  // case: S-462.2
  it('stops fetching job details and emits one non-fatal warning when timeBudgetMs is exceeded', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const requestedUrls: string[] = [];

    const mockFetch = async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);
      // Ensure deadline expires before job-detail workers run
      if (urlStr.endsWith('/actions/workflows?per_page=100')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflows: [
              { id: 303, name: 'Publish packages', path: '.github/workflows/publish.yml', state: 'active' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/actions/workflows/303/runs?')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 800001,
                name: 'Publish packages',
                path: '.github/workflows/publish.yml',
                status: 'completed',
                conclusion: 'failure',
                run_attempt: 1,
                created_at: '2026-12-27T10:00:00.000Z',
                run_started_at: '2026-12-27T10:00:05.000Z',
                updated_at: '2026-12-27T10:02:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    };

    const result = await syncReleaseReliability(
      {
        repo: 'acme/budget-demo',
        timeBudgetMs: 10,
        fetchFn: mockFetch,
        now: new Date('2026-12-27T12:00:00.000Z'),
      },
      { repoRoot, db },
    );

    expect(result.ok).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/jobs'))).toBe(false);
    expect(result.warnings).toContain(
      'Reached sync time budget; remaining failed run job details will backfill on next sync.',
    );
  });
});
