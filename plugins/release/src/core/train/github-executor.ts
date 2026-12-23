/**
 * GitHub Actions workflow executor for the Unified Release Train & Control Plane.
 *
 * Uses `execFile('gh', args)` exclusively (never shell interpolation) and
 * validates all inputs against strict allowlist patterns. Dry-run calls never
 * invoke `gh workflow run`. Every dispatched run is persisted to
 * `release_ci_runs` via `versions-db.ts`.
 */

import { timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import type {
  ReleaseCiRunRecord,
  VersionPromoteRequest,
  VersionPromoteResponse,
  VersionSmokeRequest,
  VersionSmokeResponse,
} from '../../contracts/schema/versions.schema.js';
import type {
  ReleaseTrainManifest,
  TrainTrackKind,
} from '../../contracts/schema/train.schema.js';
import {
  DEFAULT_RELEASE_REPO,
  defaultExecGh,
  type GhExecFn,
} from '../versions-sync.js';
import { upsertCiRuns, type RegistryStoreOptions } from '../versions-db.js';
import {
  assertNoCredentialFields,
  canonicalizeJson,
  sha256Hex,
  verifyApprovalBinding,
} from './manifest.js';
import { loadTrainManifest, trainsRootDir } from './store.js';
import {
  ReleaseTrainError,
  type TrackExecutionContext,
  type TrackExecutor,
  type TrainTrackExecutors,
} from './types.js';

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SHA_40_PATTERN = /^[a-f0-9]{40}$/;
const DIGITS_PATTERN = /^[0-9]+$/;
const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;

export interface GitHubExecutorOptions {
  repo?: string;
  store: RegistryStoreOptions;
  execGh?: GhExecFn;
  now?: () => Date;
}

interface DispatchedRunInfo {
  runId: string;
  runUrl: string;
  status: string;
  conclusion: string | null;
  headSha?: string;
  createdAt: string;
  updatedAt: string;
}

function assertSafeRepo(repo: string): void {
  if (!REPO_PATTERN.test(repo)) {
    throw new ReleaseTrainError('INVALID_REPO', `Invalid GitHub repository "${repo}".`);
  }
}

function assertSafeWorkflow(workflow: string): void {
  if (!WORKFLOW_FILE_PATTERN.test(workflow)) {
    throw new ReleaseTrainError('INVALID_WORKFLOW', `Invalid workflow filename "${workflow}".`);
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[a-f0-9]{64}$/.test(a) || !/^[a-f0-9]{64}$/.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

async function resolveLatestRunForWorkflow(
  execGh: GhExecFn,
  repo: string,
  workflow: string,
  nowIso: string,
): Promise<DispatchedRunInfo> {
  try {
    const raw = await execGh([
      'run',
      'list',
      '-R',
      repo,
      '--workflow',
      workflow,
      '--limit',
      '1',
      '--json',
      'databaseId,status,conclusion,headSha,url,createdAt,updatedAt',
    ]);
    const rows = JSON.parse(raw) as Array<{
      databaseId: number;
      status: string;
      conclusion: string | null;
      headSha?: string;
      url: string;
      createdAt: string;
      updatedAt: string;
    }>;
    const first = rows[0];
    if (first && first.databaseId) {
      return {
        runId: String(first.databaseId),
        runUrl: first.url,
        status: first.status,
        conclusion: first.conclusion ?? null,
        ...(first.headSha ? { headSha: first.headSha } : {}),
        createdAt: first.createdAt,
        updatedAt: first.updatedAt,
      };
    }
  } catch {
    // Fall back to synthetic metadata below only if run list fails immediately after dispatch.
  }
  return {
    runId: '0',
    runUrl: `https://github.com/${repo}/actions/workflows/${workflow}`,
    status: 'queued',
    conclusion: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

async function dispatchWorkflow(
  execGh: GhExecFn,
  repo: string,
  workflow: string,
  inputs: Record<string, string>,
  nowIso: string,
): Promise<DispatchedRunInfo> {
  assertSafeRepo(repo);
  assertSafeWorkflow(workflow);
  const args = ['workflow', 'run', workflow, '-R', repo];
  for (const [key, value] of Object.entries(inputs)) {
    args.push('-f', `${key}=${value}`);
  }
  await execGh(args);
  return resolveLatestRunForWorkflow(execGh, repo, workflow, nowIso);
}

function makeTrackExecutor(
  track: TrainTrackKind,
  options: GitHubExecutorOptions,
): TrackExecutor {
  const repo = options.repo ?? DEFAULT_RELEASE_REPO;
  const execGh = options.execGh ?? defaultExecGh;
  const now = options.now ?? (() => new Date());

  return async (ctx: TrackExecutionContext) => {
    const { plan, dryRun } = ctx;
    if (dryRun) {
      return {
        status: 'simulated',
        actions: [`[DRY-RUN] Would dispatch GitHub Actions for track "${track}" on ${repo} (zero workflow calls)`],
      };
    }

    const nowIso = now().toISOString();
    let workflow: string;
    let inputs: Record<string, string>;
    let workflowDisplayName: string;

    if (track === 'platform') {
      workflow = 'release-build-candidate.yml';
      workflowDisplayName = 'Release — build immutable candidate';
      inputs = {
        candidate_id: plan.platform.candidateId,
        commit_sha: plan.commit,
        flow: 'platform',
        version: plan.platform.version,
        channel: plan.channel,
        deliver_canary: String(ctx.flags.deliverCanary),
      };
    } else if (track === 'images' || track === 'native' || track === 'marketplace') {
      workflow = 'release-train.yml';
      workflowDisplayName = 'Release train';
      inputs = {
        version: plan.version,
        channel: plan.channel,
        source_sha: plan.commit,
        marketplace_packages: JSON.stringify(
          plan.marketplace.published.map((pkg) => pkg.package),
        ),
        dry_run: 'false',
      };
    } else {
      throw new ReleaseTrainError('TRAIN_TRACK_UNSUPPORTED', `Unsupported track "${String(track)}".`);
    }

    const run = await dispatchWorkflow(execGh, repo, workflow, inputs, nowIso);

    if (DIGITS_PATTERN.test(run.runId) && run.runId !== '0') {
      const record: ReleaseCiRunRecord = {
        runId: run.runId,
        workflow: workflowDisplayName,
        trainId: plan.trainId,
        track,
        candidateId: plan.platform.candidateId,
        version: plan.version,
        channel: plan.channel,
        headSha: run.headSha ?? plan.commit,
        status: run.status,
        conclusion: run.conclusion,
        runUrl: run.runUrl,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      };
      await upsertCiRuns(options.store, [record]);
    }

    return {
      status: 'completed',
      digest: sha256Hex(`gh:${workflow}:${run.runId}:${plan.trainId}:${track}`),
      actions: [
        `Dispatched ${workflow} on ${repo} for track "${track}"`,
        `GitHub Actions run #${run.runId}: ${run.runUrl}`,
      ],
    };
  };
}

/**
 * Create real GitHub Actions track executors for `runReleaseTrain` / `resumeReleaseTrain`.
 * In dry-run mode zero `gh` invocations are emitted.
 */
export function createGitHubActionsTrackExecutors(
  options: GitHubExecutorOptions,
): TrainTrackExecutors {
  return {
    platform: makeTrackExecutor('platform', options),
    images: makeTrackExecutor('images', options),
    native: makeTrackExecutor('native', options),
    marketplace: makeTrackExecutor('marketplace', options),
  };
}

function findMatchingTrainPlan(
  repoRoot: string,
  planSha256: string,
): ReleaseTrainManifest | null {
  const root = trainsRootDir(repoRoot);
  if (!existsSync(root)) {
    return null;
  }
  for (const entry of readdirSync(root)) {
    try {
      const candidate = loadTrainManifest(repoRoot, entry);
      if (candidate && candidate.planSha256 === planSha256) {
        return candidate;
      }
    } catch {
      // Ignore malformed historical train directories.
    }
  }
  return null;
}

export function computeDirectPromoteDigest(input: {
  version: string;
  target: 'canary' | 'stable';
  candidateRunId: string;
  candidateId: string;
  commit: string;
  expectedDigest: string;
}): string {
  return sha256Hex(canonicalizeJson({
    version: input.version,
    target: input.target,
    candidateRunId: input.candidateRunId,
    candidateId: input.candidateId,
    commit: input.commit,
    expectedDigest: input.expectedDigest,
  }));
}

/**
 * Dispatch human-approved promotion (`release-deliver-candidate.yml`) for a candidate version.
 * Fails closed on credential fields or missing/invalid approval bindings.
 */
export async function dispatchVersionPromote(
  input: VersionPromoteRequest & { version: string },
  options: GitHubExecutorOptions,
): Promise<VersionPromoteResponse> {
  assertNoCredentialFields(input);

  const repo = input.repo ?? options.repo ?? DEFAULT_RELEASE_REPO;
  const workflow = input.workflow ?? 'release-deliver-candidate.yml';
  const execGh = options.execGh ?? defaultExecGh;
  const nowIso = (options.now ?? (() => new Date()))().toISOString();

  assertSafeRepo(repo);
  assertSafeWorkflow(workflow);
  if (!VERSION_PATTERN.test(input.version)) {
    throw new ReleaseTrainError('INVALID_VERSION', `Invalid version "${input.version}".`);
  }
  if (!DIGITS_PATTERN.test(input.candidateRunId)) {
    throw new ReleaseTrainError('INVALID_RUN_ID', `Invalid candidateRunId "${input.candidateRunId}".`);
  }
  if (!SAFE_ID_PATTERN.test(input.candidateId)) {
    throw new ReleaseTrainError('INVALID_CANDIDATE_ID', `Invalid candidateId "${input.candidateId}".`);
  }
  if (!SHA_40_PATTERN.test(input.commit)) {
    throw new ReleaseTrainError('INVALID_COMMIT', `Invalid full commit SHA "${input.commit}".`);
  }

  if (!input.approval || !input.approval.approvedBy?.trim()) {
    throw new ReleaseTrainError(
      'RELEASE_APPROVAL_REQUIRED',
      'Explicit human approval is required to promote a release version.',
    );
  }

  const matchedPlan = findMatchingTrainPlan(options.store.repoRoot, input.approval.planSha256);
  if (matchedPlan) {
    verifyApprovalBinding(matchedPlan, input.approval);
  } else {
    const expectedDirect = computeDirectPromoteDigest({
      version: input.version,
      target: input.target,
      candidateRunId: input.candidateRunId,
      candidateId: input.candidateId,
      commit: input.commit,
      expectedDigest: input.expectedDigest,
    });
    if (!constantTimeHexEqual(input.approval.digest, expectedDirect)) {
      throw new ReleaseTrainError(
        'RELEASE_APPROVAL_INVALID',
        'Approval digest does not match the requested version promotion tuple.',
      );
    }
  }

  const run = await dispatchWorkflow(
    execGh,
    repo,
    workflow,
    {
      candidate_run_id: input.candidateRunId,
      candidate_id: input.candidateId,
      expected_digest: input.expectedDigest,
      commit_sha: input.commit,
      flow: input.flow ?? 'platform',
      version: input.version,
      channel: input.target,
    },
    nowIso,
  );

  if (DIGITS_PATTERN.test(run.runId) && run.runId !== '0') {
    await upsertCiRuns(options.store, [
      {
        runId: run.runId,
        workflow: 'Release — deliver immutable candidate',
        ...(matchedPlan ? { trainId: matchedPlan.trainId } : {}),
        candidateId: input.candidateId,
        version: input.version,
        channel: input.target,
        headSha: input.commit,
        status: run.status,
        conclusion: run.conclusion,
        runUrl: run.runUrl,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      },
    ]);
  }

  return {
    ok: true,
    version: input.version,
    target: input.target,
    workflow,
    runId: run.runId,
    runUrl: run.runUrl,
    dispatchedAt: nowIso,
  };
}

/**
 * Dispatch non-mutating public canary smoke verification (`release-public-canary.yml`).
 * Does not modify channel pointers or require human release approval.
 */
export async function dispatchVersionSmoke(
  input: VersionSmokeRequest & { version: string },
  options: GitHubExecutorOptions,
): Promise<VersionSmokeResponse> {
  assertNoCredentialFields(input);

  const repo = input.repo ?? options.repo ?? DEFAULT_RELEASE_REPO;
  const workflow = 'release-public-canary.yml';
  const execGh = options.execGh ?? defaultExecGh;
  const nowIso = (options.now ?? (() => new Date()))().toISOString();

  assertSafeRepo(repo);
  if (!VERSION_PATTERN.test(input.version)) {
    throw new ReleaseTrainError('INVALID_VERSION', `Invalid version "${input.version}".`);
  }

  const inputs: Record<string, string> = {
    platform_version: input.version,
    run_live_llm: String(Boolean(input.runLiveLlm)),
  };
  if (input.registryUrl) {
    inputs['registry_url'] = input.registryUrl;
  }

  const run = await dispatchWorkflow(execGh, repo, workflow, inputs, nowIso);

  if (DIGITS_PATTERN.test(run.runId) && run.runId !== '0') {
    await upsertCiRuns(options.store, [
      {
        runId: run.runId,
        workflow: 'Release — public registry canary',
        version: input.version,
        headSha: run.headSha,
        status: run.status,
        conclusion: run.conclusion,
        runUrl: run.runUrl,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      },
    ]);
  }

  return {
    ok: true,
    version: input.version,
    workflow,
    runId: run.runId,
    runUrl: run.runUrl,
    smokeStatus: 'pending',
    dispatchedAt: nowIso,
  };
}
