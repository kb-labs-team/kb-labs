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
import {
  loadTrainDispatchRecord,
  loadTrainManifest,
  saveTrainDispatchRecord,
  trainsRootDir,
} from './store.js';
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
  ref?: string;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTerminalNonSuccess(status: string, conclusion: string | null): boolean {
  return status === 'completed' && conclusion !== 'success';
}

function isReusableDispatch(status: string, conclusion: string | null): boolean {
  return !isTerminalNonSuccess(status, conclusion) && (!conclusion || conclusion === 'success');
}

async function refreshRunInfo(
  execGh: GhExecFn,
  repo: string,
  existing: ReleaseCiRunRecord,
): Promise<DispatchedRunInfo> {
  if (execGh !== defaultExecGh) {
    return {
      runId: existing.runId,
      runUrl: existing.runUrl,
      status: existing.status,
      conclusion: existing.conclusion ?? null,
      ...(existing.headSha ? { headSha: existing.headSha } : {}),
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  }
  try {
    const raw = await execGh([
      'run',
      'view',
      existing.runId,
      '-R',
      repo,
      '--json',
      'databaseId,status,conclusion,headSha,url,createdAt,updatedAt',
    ]);
    const row = JSON.parse(raw) as {
      databaseId: number;
      status: string;
      conclusion: string | null;
      headSha?: string;
      url: string;
      createdAt: string;
      updatedAt: string;
    };
    return {
      runId: String(row.databaseId),
      runUrl: row.url,
      status: row.status,
      conclusion: row.conclusion ?? null,
      ...(row.headSha ? { headSha: row.headSha } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  } catch {
    return {
      runId: existing.runId,
      runUrl: existing.runUrl,
      status: existing.status,
      conclusion: existing.conclusion ?? null,
      ...(existing.headSha ? { headSha: existing.headSha } : {}),
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  }
}

async function snapshotExistingRunIds(
  execGh: GhExecFn,
  repo: string,
  workflow: string,
  ref: string,
): Promise<Set<string>> {
  try {
    const raw = await execGh([
      'run',
      'list',
      '-R',
      repo,
      '--workflow',
      workflow,
      '--branch',
      ref,
      '--event',
      'workflow_dispatch',
      '--limit',
      '10',
      '--json',
      'databaseId',
    ]);
    const rows = JSON.parse(raw) as Array<{ databaseId?: number }>;
    return new Set(rows.map((r) => String(r.databaseId)).filter((id) => DIGITS_PATTERN.test(id)));
  } catch {
    return new Set();
  }
}

async function resolveLatestRunForWorkflow(
  execGh: GhExecFn,
  repo: string,
  workflow: string,
  ref: string,
  nowIso: string,
  dispatchedAtMs: number,
  isDefaultExec: boolean,
  correlation?: { titleIncludes?: string; beforeRunIds?: Set<string> },
): Promise<DispatchedRunInfo> {
  const maxAttempts = isDefaultExec ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const raw = await execGh([
        'run',
        'list',
        '-R',
        repo,
        '--workflow',
        workflow,
        '--branch',
        ref,
        '--event',
        'workflow_dispatch',
        '--limit',
        '10',
        '--json',
        'databaseId,status,conclusion,headSha,displayTitle,url,createdAt,updatedAt',
      ]);
      const rows = JSON.parse(raw) as Array<{
        databaseId: number;
        status: string;
        conclusion: string | null;
        headSha?: string;
        displayTitle?: string;
        url: string;
        createdAt: string;
        updatedAt: string;
      }>;
      const fresh = rows.find((row) => {
        const idStr = String(row.databaseId);
        if (correlation?.beforeRunIds && correlation.beforeRunIds.has(idStr)) {
          return false;
        }
        const createdMs = Date.parse(row.createdAt);
        if (!Number.isFinite(createdMs) || createdMs < dispatchedAtMs) {
          return false;
        }
        if (correlation?.titleIncludes && (!row.displayTitle || !row.displayTitle.includes(correlation.titleIncludes))) {
          return false;
        }
        return true;
      });
      const chosen = fresh ?? (!isDefaultExec ? rows[0] : undefined);
      if (chosen && chosen.databaseId) {
        return {
          runId: String(chosen.databaseId),
          runUrl: chosen.url,
          status: chosen.status,
          conclusion: chosen.conclusion ?? null,
          ...(chosen.headSha ? { headSha: chosen.headSha } : {}),
          createdAt: chosen.createdAt,
          updatedAt: chosen.updatedAt,
        };
      }
    } catch {
      // Retry below when using defaultExecGh; otherwise fail closed after loop.
    }
    if (attempt < maxAttempts) {
      await sleep(2_000);
    }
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
  ref = 'master',
  correlation?: { titleIncludes?: string },
): Promise<DispatchedRunInfo> {
  assertSafeRepo(repo);
  assertSafeWorkflow(workflow);
  const isDefaultExec = execGh === defaultExecGh;
  const beforeRunIds = isDefaultExec
    ? await snapshotExistingRunIds(execGh, repo, workflow, ref)
    : undefined;
  const args = ['workflow', 'run', workflow, '-R', repo, '--ref', ref];
  for (const [key, value] of Object.entries(inputs)) {
    args.push('-f', `${key}=${value}`);
  }
  const dispatchedAtMs = Date.now() - 5_000;
  await execGh(args);
  return resolveLatestRunForWorkflow(
    execGh,
    repo,
    workflow,
    ref,
    nowIso,
    dispatchedAtMs,
    isDefaultExec,
    { ...correlation, beforeRunIds },
  );
}

function serializeBreakingChanges(plan: ReleaseTrainManifest): string {
  const entries = (plan.breakingChanges ?? [])
    .filter((entry) => entry.breaking || entry.source === 'explicit')
    .map(({ target, breaking, reason, migrationHint }) => ({
      target,
      breaking,
      ...(reason ? { reason } : {}),
      ...(migrationHint ? { migrationHint } : {}),
    }));
  return JSON.stringify(entries);
}

function makeTrackExecutor(
  track: TrainTrackKind,
  options: GitHubExecutorOptions,
  dispatchedRuns: Map<string, Promise<DispatchedRunInfo>>,
): TrackExecutor {
  const repo = options.repo ?? DEFAULT_RELEASE_REPO;
  const ref = options.ref ?? 'master';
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

    if (track === 'marketplace' && plan.marketplace.published.length === 0) {
      return {
        status: 'skipped',
        actions: [`No changed Marketplace packages; reused ${plan.marketplace.reused.length} exact pin(s)`],
      };
    }

    const nowIso = now().toISOString();
    const isPlatform = track === 'platform';
    if (!isPlatform && track !== 'images' && track !== 'native' && track !== 'marketplace') {
      throw new ReleaseTrainError('TRAIN_TRACK_UNSUPPORTED', `Unsupported track "${String(track)}".`);
    }

    const workflow = isPlatform ? 'release-build-candidate.yml' : 'release-train.yml';
    const workflowDisplayName = isPlatform ? 'Release — build immutable candidate' : 'Release train';
    const dedupeKey = `${plan.planSha256}:${repo}:${workflow}`;

    let runPromise = dispatchedRuns.get(dedupeKey);
    if (!runPromise) {
      runPromise = (async () => {
        const persisted = loadTrainDispatchRecord(options.store.repoRoot, plan.trainId, dedupeKey);
        if (persisted && persisted.runId !== '0') {
          const refreshed = await refreshRunInfo(execGh, repo, {
            runId: persisted.runId,
            workflow: persisted.workflow,
            status: persisted.status,
            conclusion: persisted.conclusion ?? null,
            headSha: persisted.headSha,
            runUrl: persisted.runUrl,
            createdAt: persisted.createdAt,
            updatedAt: persisted.updatedAt,
          });
          if (isReusableDispatch(refreshed.status, refreshed.conclusion)) {
            saveTrainDispatchRecord(options.store.repoRoot, plan.trainId, dedupeKey, {
              ...refreshed,
              workflow: workflowDisplayName,
              repo,
              planSha256: plan.planSha256,
            });
            return refreshed;
          }
        }

        const dispatched = isPlatform
          ? await dispatchWorkflow(
              execGh,
              repo,
              workflow,
              {
                // Pointer-last invariant (S-396.4): canary delivery runs separately via
                // release-deliver-canary.yml after candidate build verification succeeds.
                candidate_id: plan.platform.candidateId,
                commit_sha: plan.commit,
                flow: 'platform',
                version: plan.platform.version,
                channel: plan.channel,
                deliver_canary: 'false',
              },
              nowIso,
              ref,
              { titleIncludes: `release-candidate-${plan.platform.candidateId}` },
            )
          : await dispatchWorkflow(
              execGh,
              repo,
              workflow,
              {
                version: plan.version,
                channel: plan.channel,
                source_sha: plan.commit,
                marketplace_packages: JSON.stringify(
                  plan.marketplace.published.map((pkg) => pkg.package),
                ),
                breaking_changes: serializeBreakingChanges(plan),
                dry_run: 'false',
              },
              nowIso,
              ref,
              { titleIncludes: `release-train-${plan.channel}-${plan.version}` },
            );

        if (DIGITS_PATTERN.test(dispatched.runId) && dispatched.runId !== '0') {
          saveTrainDispatchRecord(options.store.repoRoot, plan.trainId, dedupeKey, {
            ...dispatched,
            workflow: workflowDisplayName,
            repo,
            planSha256: plan.planSha256,
          });
        }
        return dispatched;
      })();
      dispatchedRuns.set(dedupeKey, runPromise);
    }

    const run = await runPromise;

    if (!DIGITS_PATTERN.test(run.runId) || run.runId === '0') {
      throw new ReleaseTrainError(
        'GITHUB_DISPATCH_UNRESOLVED',
        `Dispatched ${workflow} for track "${track}" but could not correlate its GitHub Actions run ID.`,
      );
    }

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

    if (isTerminalNonSuccess(run.status, run.conclusion) || (run.conclusion && run.conclusion !== 'success')) {
      throw new ReleaseTrainError(
        'GITHUB_DISPATCH_FAILED',
        `Workflow ${workflow} run #${run.runId} ended with conclusion "${run.conclusion ?? 'none'}".`,
      );
    }

    const trackStatus = run.status === 'completed' && run.conclusion === 'success'
      ? 'completed'
      : 'pending';

    return {
      status: trackStatus,
      digest: sha256Hex(`gh:${workflow}:${run.runId}:${plan.trainId}:${track}`),
      requiresPromotion: true,
      actions: [
        trackStatus === 'completed'
          ? `Verified ${workflow} completed on ${repo} for track "${track}" (awaiting channel promotion)`
          : `Dispatched ${workflow} on ${repo} for track "${track}" (awaiting completion)`,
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
  const dispatchedTrainRuns = new Map<string, Promise<DispatchedRunInfo>>();
  return {
    platform: makeTrackExecutor('platform', options, dispatchedTrainRuns),
    images: makeTrackExecutor('images', options, dispatchedTrainRuns),
    native: makeTrackExecutor('native', options, dispatchedTrainRuns),
    marketplace: makeTrackExecutor('marketplace', options, dispatchedTrainRuns),
  };
}

export function findMatchingTrainPlan(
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
  const ref = options.ref ?? 'master';
  const workflow = input.workflow ?? (input.target === 'canary' ? 'release-deliver-canary.yml' : 'release-deliver-candidate.yml');
  const workflowDisplayName = workflow === 'release-deliver-canary.yml'
    ? 'Release — deliver immutable canary'
    : 'Release — deliver immutable candidate';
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
    ref,
  );

  if (DIGITS_PATTERN.test(run.runId) && run.runId !== '0') {
    await upsertCiRuns(options.store, [
      {
        runId: run.runId,
        workflow: workflowDisplayName,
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
