import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createInMemoryReleaseDb } from './helpers/in-memory-db.js';
import {
  createApprovalBinding,
  planReleaseTrain,
  resumeReleaseTrain,
  sha256Hex,
} from '../../src/core/train/index.js';
import {
  createGitHubActionsTrackExecutors,
  dispatchVersionPromote,
  dispatchVersionSmoke,
} from '../../src/core/train/github-executor.js';
import { listCiRuns } from '../../src/core/versions-db.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-rel-gh-exec-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe('GitHubActionsTrackExecutor & dispatch helpers (S-407.2, S-407.3, S-407.4)', () => {
  // case: S-407.2
  it('never invokes gh workflow run during dry-run', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const calls: string[][] = [];

    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.122.0-canary.1',
      commit: 'a'.repeat(40),
      repoRoot,
    });

    const executors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: async (args) => {
        calls.push(args);
        return '';
      },
    });

    const res = await executors.platform!({
      plan,
      dryRun: true,
      credentialsAllowed: false,
      flags: { dryRun: true, pushImages: false, uploadRelease: false, deliverCanary: false },
    });

    expect(res.status).toBe('simulated');
    expect(calls).toHaveLength(0);
  });

  // case: S-407.2
  it('dispatches release-build-candidate.yml in live mode and records the run in release_ci_runs', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const calls: string[][] = [];

    const plan = planReleaseTrain({
      channel: 'stable',
      version: '2.122.0',
      commit: 'b'.repeat(40),
      repoRoot,
    });

    const executors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: async (args) => {
        calls.push(args);
        if (args[0] === 'workflow' && args[1] === 'run') {
          return 'Created workflow_dispatch event for release-build-candidate.yml';
        }
        if (args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([
            {
              databaseId: 777000111,
              workflowName: 'Release — build immutable candidate',
              status: 'queued',
              conclusion: null,
              headSha: 'b'.repeat(40),
              displayTitle: `release-candidate-${plan.platform.candidateId}`,
              url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/777000111',
              createdAt: '2026-12-24T01:00:00.000Z',
              updatedAt: '2026-12-24T01:00:01.000Z',
            },
          ]);
        }
        return '[]';
      },
    });

    const res = await executors.platform!({
      plan,
      dryRun: false,
      credentialsAllowed: true,
      flags: { dryRun: false, pushImages: false, uploadRelease: false, deliverCanary: false },
    });

    expect(res.status).toBe('pending');
    expect(calls[0]).toEqual(
      expect.arrayContaining(['workflow', 'run', 'release-build-candidate.yml', '-R', 'kb-labs-team/kb-labs']),
    );
    expect(calls[0]).toContain('deliver_canary=false');
    expect(res.actions.some((a) => a.includes('777000111'))).toBe(true);

    const stored = await listCiRuns({ repoRoot, db });
    expect(stored.runs).toHaveLength(1);
    expect(stored.runs[0]?.runId).toBe('777000111');
    expect(stored.runs[0]?.trainId).toBe(plan.trainId);
    expect(stored.runs[0]?.track).toBe('platform');
  });

  // case: S-407.4
  it('dispatches non-mutating smoke via release-public-canary.yml and records run', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const calls: string[][] = [];

    const out = await dispatchVersionSmoke(
      {
        version: '2.120.1',
        runLiveLlm: false,
        repo: 'kb-labs-team/kb-labs',
      },
      {
        store: { repoRoot, db },
        execGh: async (args) => {
          calls.push(args);
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([
              {
                databaseId: 888000222,
                workflowName: 'Release — public registry canary',
                status: 'queued',
                conclusion: null,
                headSha: 'c'.repeat(40),
                displayTitle: 'Release — public registry canary',
                url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/888000222',
                createdAt: '2026-12-24T01:05:00.000Z',
                updatedAt: '2026-12-24T01:05:01.000Z',
              },
            ]);
          }
          return '';
        },
      },
    );

    expect(out.ok).toBe(true);
    expect(out.workflow).toBe('release-public-canary.yml');
    expect(out.runId).toBe('888000222');
    expect(out.smokeStatus).toBe('pending');
    expect(calls[0]).toEqual(
      expect.arrayContaining(['workflow', 'run', 'release-public-canary.yml', '-f', 'platform_version=2.120.1']),
    );
  });

  // case: S-407.3
  it('rejects promotion with invalid approval and dispatches release-deliver-candidate.yml with valid approval', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '2.122.0',
      commit: 'd'.repeat(40),
      repoRoot,
    });
    const digest = sha256Hex('bundle-bytes');

    await expect(
      dispatchVersionPromote(
        {
          version: '2.122.0',
          target: 'stable',
          candidateRunId: '51224047962',
          candidateId: plan.platform.candidateId,
          commit: 'd'.repeat(40),
          expectedDigest: digest,
          flow: 'platform',
          repo: 'kb-labs-team/kb-labs',
          approval: {
            approvedBy: 'alice',
            approvedAt: '2026-12-24T01:00:00.000Z',
            planSha256: '0'.repeat(64),
            commit: 'd'.repeat(40),
            channel: 'stable',
            versions: { platform: '2.122.0' },
            digest: '0'.repeat(64),
          },
        },
        { store: { repoRoot, db }, execGh: async () => '' },
      ),
    ).rejects.toThrow();

    const approval = createApprovalBinding(plan, 'kirill');
    const out = await dispatchVersionPromote(
      {
        version: '2.122.0',
        target: 'stable',
        candidateRunId: '51224047962',
        candidateId: plan.platform.candidateId,
        commit: 'd'.repeat(40),
        expectedDigest: digest,
        flow: 'platform',
        repo: 'kb-labs-team/kb-labs',
        approval,
      },
      {
        store: { repoRoot, db },
        execGh: async (args) => {
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([
              {
                databaseId: 999000333,
                workflowName: 'Release — deliver immutable candidate',
                status: 'queued',
                conclusion: null,
                headSha: 'd'.repeat(40),
                displayTitle: 'Release — deliver immutable candidate',
                url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/999000333',
                createdAt: '2026-12-24T01:10:00.000Z',
                updatedAt: '2026-12-24T01:10:01.000Z',
              },
            ]);
          }
          return '';
        },
      },
    );

    expect(out.ok).toBe(true);
    expect(out.runId).toBe('999000333');
    expect(out.workflow).toBe('release-deliver-candidate.yml');
  });

  // case: S-407.6
  it('deduplicates release-train.yml across resume, forwards breaking_changes, tracks pending/completed, and skips unchanged marketplace', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const dispatchCalls: string[][] = [];

    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.abc123def',
      commit: 'e'.repeat(40),
      breakingChanges: [{ target: '@kb-labs/mind', breaking: true, reason: 'Schema v2' }],
      marketplace: [
        {
          package: '@kb-labs/mind',
          kind: 'plugin',
          baseVersion: '2.122.0',
          source: 'registry',
          sha256: '1'.repeat(64),
          integrity: 'sha512-test',
          fingerprint: 'fp-new',
          previousFingerprint: 'fp-old',
          previousVersion: '2.122.0',
        },
      ],
      repoRoot,
    });

    const mockExecGh = async (args: string[]) => {
      if (args[0] === 'workflow' && args[1] === 'run') {
        dispatchCalls.push(args);
        return 'Created workflow_dispatch event';
      }
      if (args[0] === 'run' && args[1] === 'list') {
        return JSON.stringify([
          {
            databaseId: 555000111,
            workflowName: 'Release train',
            status: 'queued',
            conclusion: null,
            headSha: 'e'.repeat(40),
            displayTitle: 'Release train',
            url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/555000111',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ]);
      }
      return '[]';
    };

    const executors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: mockExecGh,
    });

    const flags = { dryRun: false, pushImages: true, uploadRelease: true, deliverCanary: true };
    const [imagesRes, nativeRes, marketRes] = await Promise.all([
      executors.images!({ plan, dryRun: false, credentialsAllowed: true, flags }),
      executors.native!({ plan, dryRun: false, credentialsAllowed: true, flags }),
      executors.marketplace!({ plan, dryRun: false, credentialsAllowed: true, flags }),
    ]);

    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0]).toEqual(
      expect.arrayContaining(['workflow', 'run', 'release-train.yml', '-R', 'kb-labs-team/kb-labs', '--ref', 'master']),
    );
    const breakingArg = dispatchCalls[0]?.find((arg) => arg.startsWith('breaking_changes='));
    expect(breakingArg).toBeDefined();
    expect(breakingArg).toContain('@kb-labs/mind');
    expect(imagesRes.status).toBe('pending');
    expect(nativeRes.status).toBe('pending');
    expect(marketRes.status).toBe('pending');

    // A fresh executor instance (simulating resume) reuses the persisted run without redispatching.
    const resumedExecutors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: mockExecGh,
    });
    const resumedRes = await resumedExecutors.images!({ plan, dryRun: false, credentialsAllowed: true, flags });
    expect(resumedRes.status).toBe('pending');
    expect(dispatchCalls).toHaveLength(1);

    // Completed + failed runs behave strictly (no false completion).
    const failedExecutors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: async (args) => {
        if (args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([
            {
              databaseId: 555000222,
              status: 'completed',
              conclusion: 'failure',
              headSha: 'e'.repeat(40),
              displayTitle: `release-candidate-${plan.platform.candidateId}`,
              url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/555000222',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ]);
        }
        return '';
      },
    });
    await expect(
      failedExecutors.platform!({ plan, dryRun: false, credentialsAllowed: true, flags }),
    ).rejects.toThrow(/conclusion "failure"/);

    // Zero changed marketplace packages → skip with zero dispatches
    const unchangedPlan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.def456ghi',
      commit: 'f'.repeat(40),
      marketplace: [],
      repoRoot,
    });
    const unchangedCalls: string[][] = [];
    const unchangedExecutors = createGitHubActionsTrackExecutors({
      repo: 'kb-labs-team/kb-labs',
      store: { repoRoot, db },
      execGh: async (args) => {
        unchangedCalls.push(args);
        return '[]';
      },
    });
    const skippedRes = await unchangedExecutors.marketplace!({
      plan: unchangedPlan,
      dryRun: false,
      credentialsAllowed: true,
      flags,
    });
    expect(skippedRes.status).toBe('skipped');
    expect(unchangedCalls).toHaveLength(0);
  });

  // case: S-407.6
  it('reuses platform build by planSha256, redispatches when planSha256 changes, forwards breaking:false, and keeps simulated resume out of promoted', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const dispatchCalls: string[][] = [];
    let seq = 100;

    const mockExecGh = async (args: string[]) => {
      if (args[0] === 'workflow' && args[1] === 'run') {
        dispatchCalls.push(args);
        seq += 1;
        return 'dispatched';
      }
      if (args[0] === 'run' && args[1] === 'list') {
        return JSON.stringify([
          {
            databaseId: 800000 + seq,
            status: 'queued',
            conclusion: null,
            headSha: '9'.repeat(40),
            displayTitle: 'release-candidate',
            url: `https://github.com/kb-labs-team/kb-labs/actions/runs/${800000 + seq}`,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ]);
      }
      return '[]';
    };

    const planA = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.aaa111222',
      commit: '1'.repeat(40),
      breakingChanges: [{ target: '@kb-labs/mind', breaking: false, reason: 'False positive cleared' }],
      repoRoot,
    });
    const flags = { dryRun: false, pushImages: true, uploadRelease: true, deliverCanary: false };

    const exec1 = createGitHubActionsTrackExecutors({ repo: 'kb-labs-team/kb-labs', store: { repoRoot, db }, execGh: mockExecGh });
    const plat1 = await exec1.platform!({ plan: planA, dryRun: false, credentialsAllowed: true, flags });
    expect(plat1.status).toBe('pending');
    expect(dispatchCalls).toHaveLength(1);

    // Same planSha256 on fresh executor instance reuses the persisted platform run.
    const exec2 = createGitHubActionsTrackExecutors({ repo: 'kb-labs-team/kb-labs', store: { repoRoot, db }, execGh: mockExecGh });
    const plat2 = await exec2.platform!({ plan: planA, dryRun: false, credentialsAllowed: true, flags });
    expect(plat2.status).toBe('pending');
    expect(dispatchCalls).toHaveLength(1);

    // Explicit breaking:false override is forwarded to release-train.yml.
    await exec2.images!({ plan: planA, dryRun: false, credentialsAllowed: true, flags });
    expect(dispatchCalls).toHaveLength(2);
    const breakingArg = dispatchCalls[1]?.find((a) => a.startsWith('breaking_changes='));
    expect(breakingArg).toContain('"breaking":false');

    // Regenerated plan with same version/commit (same trainId) but different planSha256 dispatches fresh.
    const planB = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.aaa111222',
      commit: '1'.repeat(40),
      breakingChanges: [{ target: '@kb-labs/mind', breaking: true, reason: 'Now breaking' }],
      repoRoot,
    });
    expect(planB.trainId).toBe(planA.trainId);
    expect(planB.planSha256).not.toBe(planA.planSha256);
    await exec2.images!({ plan: planB, dryRun: false, credentialsAllowed: true, flags });
    expect(dispatchCalls).toHaveLength(3);

    // Partially simulated resume returns rehearsed (never promoted).
    const approval = createApprovalBinding(planB, 'reviewer@example.com');
    const nowIso = new Date().toISOString();
    const partialRes = await resumeReleaseTrain({
      plan: planB,
      approval,
      checkpoint: {
        trainId: planB.trainId,
        planSha256: planB.planSha256,
        completedTracks: ['marketplace'],
        trackResults: {
          marketplace: {
            track: 'marketplace',
            status: 'completed',
            startedAt: nowIso,
            completedAt: nowIso,
            durationMs: 0,
            actions: ['done'],
          },
        },
        updatedAt: nowIso,
      },
      executors: {
        images: async () => ({ status: 'simulated', actions: ['sim'] }),
        native: async () => ({ status: 'simulated', actions: ['sim'] }),
        platform: async () => ({ status: 'simulated', actions: ['sim'] }),
      },
    });
    expect(partialRes.state).toBe('rehearsed');
  });

  // case: S-407.6
  it('routes canary promotion to release-deliver-canary.yml by default', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const plan = planReleaseTrain({
      channel: 'canary',
      version: '2.123.0-canary.abc123def',
      commit: 'a'.repeat(40),
      repoRoot,
    });
    const digest = sha256Hex('canary-bundle');
    const approval = createApprovalBinding(plan, 'kirill');
    const calls: string[][] = [];

    const out = await dispatchVersionPromote(
      {
        version: '2.123.0-canary.abc123def',
        target: 'canary',
        candidateRunId: '51862732486',
        candidateId: plan.platform.candidateId,
        commit: 'a'.repeat(40),
        expectedDigest: digest,
        flow: 'platform',
        repo: 'kb-labs-team/kb-labs',
        approval,
      },
      {
        store: { repoRoot, db },
        execGh: async (args) => {
          calls.push(args);
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([
              {
                databaseId: 999000444,
                workflowName: 'Release — deliver immutable canary',
                status: 'queued',
                conclusion: null,
                headSha: 'a'.repeat(40),
                url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/999000444',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ]);
          }
          return '';
        },
      },
    );

    expect(out.ok).toBe(true);
    expect(out.workflow).toBe('release-deliver-canary.yml');
    expect(calls[0]).toEqual(
      expect.arrayContaining(['workflow', 'run', 'release-deliver-canary.yml', '-R', 'kb-labs-team/kb-labs', '--ref', 'master']),
    );
    const stored = await listCiRuns({ repoRoot, db });
    expect(stored.runs[0]?.workflow).toBe('Release — deliver immutable canary');
  });
});
