import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createInMemoryReleaseDb } from './helpers/in-memory-db.js';
import {
  createApprovalBinding,
  planReleaseTrain,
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

    expect(res.status).toBe('completed');
    expect(calls[0]).toEqual(
      expect.arrayContaining(['workflow', 'run', 'release-build-candidate.yml', '-R', 'kb-labs-team/kb-labs']),
    );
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
});
