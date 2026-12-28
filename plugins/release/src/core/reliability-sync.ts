/**
 * Repo-agnostic ingestion & sync for the Release Reliability Analytics ledger.
 *
 * Sources:
 *  - Native local `.kb/release/history/<scope>/<id>/report.json`
 *  - Native local `.kb/release/trains/<trainId>/{manifest.json,checkpoint.json,rollbacks/*.json}`
 *  - GitHub Actions attempt-level runs using `X-GitHub-Api-Version: 2026-03-10`
 *
 * ZERO hardcoded repository names, workflow filenames, or tracks.
 * Repository resolves from: explicit arg -> plugin config -> `git remote get-url origin`.
 * If `documentDatabase` is unavailable, returns `storageStatus: 'unavailable'`
 * and `healthState: 'degraded'` without touching any file cache.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  ReliabilityChannel,
  ReliabilitySyncResponse,
  ReleaseAttemptOutcome,
  ReleaseAttemptRecord,
  ReleaseEventRecord,
  ReleaseExecutionRecord,
  ReleaseOperation,
  ReleaseTrack,
} from '../contracts/schema/reliability.schema.js';
import type {
  DiscoveredWorkflowItem,
  DiscoverWorkflowsResponse,
} from '../contracts/schema/settings.schema.js';
import { dirToScope } from '../shared/utils.js';
import {
  RELIABILITY_CLASSIFIER_VERSION,
  classifyReliabilityFailure,
  redactAndTruncateSummary,
  type ReliabilityFailureJobSignal,
} from './reliability-analytics.js';
import {
  buildAttemptKey,
  buildEventKey,
  buildExecutionKey,
  listReliabilityLedger,
  resolveReliabilityDb,
  upsertReleaseAttempts,
  upsertReleaseEvents,
  upsertReleaseExecutions,
  type ReliabilityStoreOptions,
} from './reliability-db.js';
import {
  resolveEffectiveReleaseSettings,
  toReleaseConfigOverlay,
} from './settings-store.js';
import type { ReleaseConfig } from './types.js';

const execFileAsync = promisify(execFile);

export const GITHUB_REST_API_VERSION = '2026-03-10' as const;
export const DEFAULT_RELIABILITY_SYNC_LIMIT = 60;
export const GITHUB_SYNC_CONCURRENCY = 6;

export type GitExecFn = (args: string[], cwd: string) => Promise<string>;
export type GhApiExecFn = (args: string[]) => Promise<string>;
export type ReliabilityFetchFn = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SyncReleaseReliabilityInput {
  repo?: string;
  scope?: string;
  limit?: number;
  timeBudgetMs?: number;
  config?: Pick<ReleaseConfig, 'repository' | 'controlPlane' | 'reliability'>;
  fetchFn?: ReliabilityFetchFn;
  execGit?: GitExecFn;
  execGh?: GhApiExecFn;
  now?: Date;
}

export function parseGitHubRepoFromRemoteUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const url = rawUrl.trim();
  // SSH scp-like: git@github.com:owner/repo(.git)
  const sshScp = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (sshScp?.[1]) {
    return sshScp[1];
  }
  // SSH URL: ssh://git@github.com/owner/repo(.git)
  const sshUrl = /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (sshUrl?.[1]) {
    return sshUrl[1];
  }
  // HTTPS URL: https://github.com/owner/repo(.git)
  const httpsUrl = /^https?:\/\/(?:[^@/]+@)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (httpsUrl?.[1]) {
    return httpsUrl[1];
  }
  return null;
}

async function defaultExecGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 10_000,
  });
  return stdout;
}

async function defaultExecGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    encoding: 'utf-8',
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Non-secret check indicating whether GitHub REST authentication is available
 * via `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.
 */
export async function hasGitHubAuth(): Promise<boolean> {
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (envToken.length > 0) {
    return true;
  }
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      encoding: 'utf-8',
      timeout: 5_000,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function resolveGitHubTokenOnce(opts: {
  execGh?: GhApiExecFn;
}): Promise<string | null> {
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (envToken.length > 0) {
    return envToken;
  }
  // If a caller injected a custom execGh override for testing, avoid shelling out.
  if (opts.execGh) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      encoding: 'utf-8',
      timeout: 5_000,
    });
    const token = stdout.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function buildAttemptRunUrl(
  attemptHtmlUrl: string | undefined,
  runHtmlUrl: string | undefined,
  attemptNum: number,
): string | undefined {
  const suffix = `/attempts/${attemptNum}`;
  if (attemptHtmlUrl && attemptHtmlUrl.includes(suffix)) {
    return attemptHtmlUrl;
  }
  const baseRaw = attemptHtmlUrl || runHtmlUrl;
  if (!baseRaw) {
    return undefined;
  }
  const base = baseRaw.replace(/\/attempts\/\d+\/?$/, '').replace(/\/+$/, '');
  return `${base}${suffix}`;
}

export async function resolveReliabilityRepo(input: {
  repoRoot: string;
  explicitRepo?: string;
  config?: Pick<ReleaseConfig, 'repository' | 'controlPlane' | 'reliability'>;
  execGit?: GitExecFn;
}): Promise<string | null> {
  const candidate =
    input.explicitRepo?.trim() ||
    input.config?.reliability?.repository?.trim() ||
    input.config?.controlPlane?.repository?.trim() ||
    input.config?.repository?.trim();
  if (candidate && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(candidate)) {
    return candidate;
  }

  const execGit = input.execGit ?? defaultExecGit;
  try {
    const remoteUrl = await execGit(['remote', 'get-url', 'origin'], input.repoRoot);
    return parseGitHubRepoFromRemoteUrl(remoteUrl);
  } catch {
    return null;
  }
}

function inferOperation(text: string): ReleaseOperation {
  const lower = text.toLowerCase();
  if (/rollback/.test(lower)) { return 'rollback'; }
  if (/smoke/.test(lower)) { return 'smoke'; }
  if (/promote|deliver/.test(lower)) { return 'promote'; }
  if (/publish|release/.test(lower)) { return 'publish'; }
  if (/stage/.test(lower)) { return 'stage'; }
  if (/verify|check|gate|validate/.test(lower)) { return 'verify'; }
  if (/build|candidate/.test(lower)) { return 'build'; }
  if (/plan/.test(lower)) { return 'plan'; }
  if (/train/.test(lower)) { return 'train'; }
  return 'unknown';
}

function inferTrack(text: string): ReleaseTrack {
  const lower = text.toLowerCase();
  if (/image|docker|container|ghcr/.test(lower)) { return 'images'; }
  if (/native|macos|desktop|tauri|electron|dmg/.test(lower)) { return 'native'; }
  if (/binar|cli-bin|goreleaser/.test(lower)) { return 'binaries'; }
  if (/marketplace|plugin|extension/.test(lower)) { return 'marketplace'; }
  if (/npm|package/.test(lower)) { return 'npm'; }
  if (/platform|train/.test(lower)) { return 'platform'; }
  return 'other';
}

function inferChannel(text: string): ReliabilityChannel {
  const lower = text.toLowerCase();
  if (/canary|next|alpha|beta/.test(lower)) { return 'canary'; }
  if (/-rc\.|\brc\b/.test(lower)) { return 'rc'; }
  if (/candidate/.test(lower)) { return 'candidate'; }
  if (/stable|prod|latest|release/.test(lower)) { return 'stable'; }
  return 'unknown';
}

function isReleaseRelatedWorkflow(
  workflowName: string,
  workflowPath: string,
  config?: Pick<ReleaseConfig, 'reliability'>,
): boolean {
  const mappings = config?.reliability?.workflowMappings ?? [];
  if (mappings.length > 0) {
    const hay = `${workflowName} ${workflowPath}`.toLowerCase();
    return mappings.some((m) => hay.includes(m.workflow.toLowerCase()));
  }
  return /release|publish|promote|deliver|canary|rollback|smoke|train/i.test(
    `${workflowName} ${workflowPath}`,
  );
}

function resolveWorkflowMeta(
  workflowName: string,
  workflowPath: string,
  displayTitle: string,
  config?: Pick<ReleaseConfig, 'reliability'>,
): { operation: ReleaseOperation; track: ReleaseTrack; channel: ReliabilityChannel } {
  const mappings = config?.reliability?.workflowMappings ?? [];
  const hay = `${workflowName} ${workflowPath}`.toLowerCase();
  const matched = mappings.find((m) => hay.includes(m.workflow.toLowerCase()));
  if (matched) {
    return {
      operation: matched.operation,
      track: matched.track,
      channel: matched.channel ?? inferChannel(`${displayTitle} ${workflowName}`),
    };
  }
  const combined = `${workflowName} ${workflowPath} ${displayTitle}`;
  return {
    operation: inferOperation(combined),
    track: inferTrack(combined),
    channel: inferChannel(combined),
  };
}

function extractVersion(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }
  const match = /\b([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?)\b/.exec(text);
  return match?.[1];
}

function mapGhOutcome(status: string, conclusion: string | null | undefined): ReleaseAttemptOutcome {
  if (status !== 'completed') {
    return 'in_progress';
  }
  switch (conclusion) {
    case 'success':
      return 'success';
    case 'failure':
    case 'startup_failure':
    case 'action_required':
      return 'failure';
    case 'cancelled':
      return 'cancelled';
    case 'timed_out':
      return 'timed_out';
    case 'skipped':
    case 'neutral':
      return 'skipped';
    default:
      return 'unknown';
  }
}

function computeDurationMs(startIso: string | undefined, endIso: string | undefined): number | undefined {
  if (!startIso || !endIso) {
    return undefined;
  }
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e < s) {
    return undefined;
  }
  return e - s;
}

interface CollectorBundle {
  executions: ReleaseExecutionRecord[];
  attempts: ReleaseAttemptRecord[];
  events: ReleaseEventRecord[];
  warnings: string[];
}

interface LocalReportShape {
  ts?: string;
  scope?: string;
  stage?: string;
  plan?: { channel?: string; flow?: string };
  result?: {
    ok?: boolean;
    version?: string;
    timingMs?: number;
    errors?: string[];
  };
}

function collectLocalHistory(
  repoRoot: string,
  projectScope: string | undefined,
  repoLabel: string,
  syncedAt: string,
): CollectorBundle {
  const bundle: CollectorBundle = { executions: [], attempts: [], events: [], warnings: [] };
  const historyDir = join(repoRoot, '.kb', 'release', 'history');
  if (!existsSync(historyDir)) {
    return bundle;
  }

  try {
    const scopeDirs = readdirSync(historyDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const scopeEntry of scopeDirs) {
      const scope = dirToScope(scopeEntry.name);
      if (projectScope && scope !== projectScope) {
        continue;
      }
      const scopePath = join(historyDir, scopeEntry.name);
      const releaseDirs = readdirSync(scopePath, { withFileTypes: true }).filter((d) => d.isDirectory());
      for (const relEntry of releaseDirs) {
        const reportPath = join(scopePath, relEntry.name, 'report.json');
        if (!existsSync(reportPath)) {
          continue;
        }
        try {
          const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as LocalReportShape;
          const startedAt = typeof report.ts === 'string' ? report.ts : syncedAt;
          const durationMs =
            typeof report.result?.timingMs === 'number' && Number.isFinite(report.result.timingMs) && report.result.timingMs >= 0
              ? report.result.timingMs
              : undefined;
          const completedAt =
            durationMs !== undefined
              ? new Date(Date.parse(startedAt) + durationMs).toISOString()
              : startedAt;
          const ok = Boolean(report.result?.ok);
          const outcome: ReleaseAttemptOutcome = ok ? 'success' : 'failure';
          const stageLower = (report.stage ?? '').toLowerCase();
          const isRollback = stageLower === 'rollback';
          const operation: ReleaseOperation = isRollback
            ? 'rollback'
            : stageLower === 'verifying' || stageLower === 'checking'
              ? 'verify'
              : stageLower === 'planning'
                ? 'plan'
                : 'publish';
          const channel = inferChannel(report.plan?.channel ?? report.result?.version ?? '');
          const errorText = report.result?.errors?.filter(Boolean).join('; ');
          const classification = !ok
            ? classifyReliabilityFailure({ error: errorText || `Local release failed at stage ${report.stage ?? 'unknown'}` })
            : undefined;

          const executionId = buildExecutionKey({
            projectScope: report.scope || scope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: relEntry.name,
          });
          const attemptId = buildAttemptKey({
            projectScope: report.scope || scope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: relEntry.name,
            attempt: 1,
          });

          bundle.executions.push({
            executionId,
            projectScope: report.scope || scope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: relEntry.name,
            workflow: report.plan?.flow ? `local:${report.plan.flow}` : 'local:release',
            operation,
            track: inferTrack(report.plan?.flow ?? 'npm'),
            channel,
            ...(report.result?.version ? { version: report.result.version } : {}),
            startedAt,
            completedAt,
            ...(durationMs !== undefined ? { durationMs } : {}),
            attemptCount: 1,
            firstAttemptOutcome: outcome,
            finalOutcome: outcome,
            recoveredOnRetry: false,
            isRollback,
            ...(classification ? { failureClass: classification.failureClass, failureSummary: classification.summary } : {}),
            syncedAt,
          });

          bundle.attempts.push({
            attemptId,
            executionId,
            projectScope: report.scope || scope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: relEntry.name,
            attempt: 1,
            status: 'completed',
            outcome,
            startedAt,
            completedAt,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(classification
              ? {
                  failureClass: classification.failureClass,
                  failureRule: classification.rule,
                  failureSummary: classification.summary,
                }
              : {}),
            classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
            syncedAt,
          });

          bundle.events.push({
            eventId: buildEventKey({
              projectScope: report.scope || scope,
              provider: 'local',
              repo: repoLabel,
              externalRunId: relEntry.name,
              attempt: 1,
              kind: ok ? 'succeeded' : 'failed',
              occurredAt: completedAt,
            }),
            executionId,
            projectScope: report.scope || scope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: relEntry.name,
            attempt: 1,
            kind: ok ? 'succeeded' : 'failed',
            occurredAt: completedAt,
            summary: redactAndTruncateSummary(
              ok
                ? `Local release ${report.result?.version ?? relEntry.name} completed`
                : classification?.summary || 'Local release failed',
            ),
            syncedAt,
          });
        } catch {
          bundle.warnings.push(`Skipped unreadable local release report: ${relEntry.name}`);
        }
      }
    }
  } catch (err) {
    bundle.warnings.push(`Local history scan failed: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`);
  }

  return bundle;
}

interface TrainManifestShape {
  trainId?: string;
  channel?: string;
  version?: string;
  commit?: string;
  state?: string;
  createdAt?: string;
  updatedAt?: string;
}

interface TrainRollbackShape {
  receiptId?: string;
  reason?: string;
  rolledBackAt?: string;
}

function collectLocalTrains(
  repoRoot: string,
  projectScope: string,
  repoLabel: string,
  syncedAt: string,
): CollectorBundle {
  const bundle: CollectorBundle = { executions: [], attempts: [], events: [], warnings: [] };
  const trainsDir = join(repoRoot, '.kb', 'release', 'trains');
  if (!existsSync(trainsDir)) {
    return bundle;
  }

  try {
    const entries = readdirSync(trainsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const entry of entries) {
      const manifestPath = join(trainsDir, entry.name, 'manifest.json');
      if (!existsSync(manifestPath)) {
        continue;
      }
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as TrainManifestShape;
        const trainId = manifest.trainId || entry.name;
        const startedAt = manifest.createdAt || manifest.updatedAt || syncedAt;
        const completedAt = manifest.updatedAt || startedAt;
        const durationMs = computeDurationMs(startedAt, completedAt);
        const state = manifest.state || 'unknown';

        const rollbacksDir = join(trainsDir, entry.name, 'rollbacks');
        const rollbackReceipts: TrainRollbackShape[] = [];
        if (existsSync(rollbacksDir)) {
          for (const f of readdirSync(rollbacksDir).filter((name) => name.endsWith('.json')).sort()) {
            try {
              rollbackReceipts.push(
                JSON.parse(readFileSync(join(rollbacksDir, f), 'utf-8')) as TrainRollbackShape,
              );
            } catch {
              // Skip unreadable rollback receipt
            }
          }
        }

        const isRollback = state === 'rolled-back' || rollbackReceipts.length > 0;
        const outcome: ReleaseAttemptOutcome =
          state === 'promoted' || state === 'completed'
            ? 'success'
            : state === 'failed'
              ? 'failure'
              : state === 'rolled-back'
                ? 'success'
                : state === 'running'
                  ? 'in_progress'
                  : 'unknown';

        const executionId = buildExecutionKey({
          projectScope,
          provider: 'local',
          repo: repoLabel,
          externalRunId: trainId,
        });
        const attemptId = buildAttemptKey({
          projectScope,
          provider: 'local',
          repo: repoLabel,
          externalRunId: trainId,
          attempt: 1,
        });

        const latestRollback = rollbackReceipts[rollbackReceipts.length - 1];
        const summary = isRollback
          ? redactAndTruncateSummary(latestRollback?.reason ? `Rollback: ${latestRollback.reason}` : `Release train ${trainId} rolled back`)
          : undefined;

        bundle.executions.push({
          executionId,
          projectScope,
          provider: 'local',
          repo: repoLabel,
          externalRunId: trainId,
          workflow: 'local:release-train',
          operation: isRollback ? 'rollback' : 'train',
          track: 'platform',
          channel: inferChannel(manifest.channel ?? manifest.version ?? ''),
          ...(manifest.version ? { version: manifest.version } : {}),
          ...(manifest.commit && manifest.commit.length >= 7 ? { commitSha: manifest.commit } : {}),
          startedAt,
          completedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
          attemptCount: 1,
          firstAttemptOutcome: outcome,
          finalOutcome: outcome,
          recoveredOnRetry: false,
          isRollback,
          ...(state === 'failed' ? { failureClass: 'unknown' as const, failureSummary: `Train ${trainId} failed` } : {}),
          ...(isRollback && summary ? { failureSummary: summary } : {}),
          syncedAt,
        });

        bundle.attempts.push({
          attemptId,
          executionId,
          projectScope,
          provider: 'local',
          repo: repoLabel,
          externalRunId: trainId,
          attempt: 1,
          status: outcome === 'in_progress' ? 'in_progress' : 'completed',
          outcome,
          startedAt,
          completedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(isRollback && summary ? { failureSummary: summary } : {}),
          classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
          syncedAt,
        });

        if (isRollback) {
          const occurredAt = latestRollback?.rolledBackAt || completedAt;
          bundle.events.push({
            eventId: buildEventKey({
              projectScope,
              provider: 'local',
              repo: repoLabel,
              externalRunId: trainId,
              attempt: 1,
              kind: 'rollback_recorded',
              occurredAt,
            }),
            executionId,
            projectScope,
            provider: 'local',
            repo: repoLabel,
            externalRunId: trainId,
            attempt: 1,
            kind: 'rollback_recorded',
            occurredAt,
            summary: summary || `Rollback recorded for ${trainId}`,
            syncedAt,
          });
        }
      } catch {
        bundle.warnings.push(`Skipped unreadable local train manifest: ${entry.name}`);
      }
    }
  } catch (err) {
    bundle.warnings.push(`Local train scan failed: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`);
  }

  return bundle;
}

interface GhApiWorkflowItem {
  id: number;
  name?: string;
  path?: string;
  state?: string;
}

const MAX_WORKFLOW_DISCOVERY_PAGES = 3;
const MAX_JOB_DETAIL_FETCHES = 40;
const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled']);

interface GhApiJobStepItem {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

interface GhApiJobItem {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  steps?: GhApiJobStepItem[];
}

interface GhApiRunItem {
  id: number;
  name?: string;
  path?: string;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  head_sha?: string;
  display_title?: string;
  html_url?: string;
  created_at: string;
  run_started_at?: string;
  updated_at?: string;
}

function compareRunsNewestFirst(a: GhApiRunItem, b: GhApiRunItem): number {
  const aMs = Date.parse(a.created_at);
  const bMs = Date.parse(b.created_at);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return b.created_at.localeCompare(a.created_at);
}

interface GitHubClientOpts {
  fetchFn?: ReliabilityFetchFn;
  execGh?: GhApiExecFn;
  resolvedToken?: string | null;
}

async function listAllGitHubWorkflows(
  repo: string,
  opts: GitHubClientOpts,
): Promise<GhApiWorkflowItem[]> {
  const workflows: GhApiWorkflowItem[] = [];
  for (let page = 1; page <= MAX_WORKFLOW_DISCOVERY_PAGES; page++) {
    const path =
      page === 1
        ? `/repos/${repo}/actions/workflows?per_page=100`
        : `/repos/${repo}/actions/workflows?per_page=100&page=${page}`;
    const payload = await fetchGitHubJson<{
      total_count?: number;
      workflows?: GhApiWorkflowItem[];
    }>(path, opts);
    const items = Array.isArray(payload.workflows) ? payload.workflows : [];
    workflows.push(...items);
    const totalCount =
      typeof payload.total_count === 'number' ? payload.total_count : items.length;
    if (items.length < 100 || workflows.length >= totalCount) {
      break;
    }
  }
  return workflows;
}

async function listMatchingGitHubWorkflows(
  repo: string,
  config: Pick<ReleaseConfig, 'reliability'> | undefined,
  opts: GitHubClientOpts,
): Promise<GhApiWorkflowItem[]> {
  const workflows = await listAllGitHubWorkflows(repo, opts);
  return workflows.filter((wf) =>
    isReleaseRelatedWorkflow(wf.name ?? '', wf.path ?? '', config),
  );
}

/**
 * Discover all GitHub Actions workflows in a repository and suggest
 * repo-agnostic `(operation, track, channel)` mappings for each workflow.
 */
export async function discoverGitHubWorkflows(input: {
  repo: string;
  fetchFn?: ReliabilityFetchFn;
  execGh?: GhApiExecFn;
}): Promise<DiscoverWorkflowsResponse> {
  const resolvedToken = await resolveGitHubTokenOnce({ execGh: input.execGh });
  const workflows = await listAllGitHubWorkflows(input.repo, {
    fetchFn: input.fetchFn,
    execGh: input.execGh,
    resolvedToken,
  });

  const items: DiscoveredWorkflowItem[] = workflows.map((wf) => {
    const name = wf.name?.trim() || wf.path?.trim() || `workflow-${wf.id}`;
    const path = wf.path?.trim() || name;
    const hay = `${name} ${path}`;
    return {
      id: wf.id,
      name,
      path,
      state: wf.state?.trim() || 'active',
      suggestedOperation: inferOperation(hay),
      suggestedTrack: inferTrack(hay),
      suggestedChannel: inferChannel(hay),
    };
  });

  return {
    repo: input.repo,
    workflows: items,
  };
}

async function fetchGitHubJson<T>(
  path: string,
  opts: GitHubClientOpts,
): Promise<T> {
  const token =
    opts.resolvedToken !== undefined
      ? opts.resolvedToken
      : opts.execGh
        ? null
        : (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim() || null;

  const useFetch = Boolean(opts.fetchFn) || (token !== null && !opts.execGh);
  if (useFetch) {
    const fetchImpl = opts.fetchFn ?? globalThis.fetch;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_REST_API_VERSION,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const res = await fetchImpl(`https://api.github.com${path}`, { headers });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status} for ${path}`);
    }
    return (await res.json()) as T;
  }

  const execGh = opts.execGh ?? defaultExecGh;
  const raw = await execGh([
    'api',
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    `X-GitHub-Api-Version: ${GITHUB_REST_API_VERSION}`,
    path,
  ]);
  return JSON.parse(raw) as T;
}

async function collectGitHubActionsAttempts(input: {
  repo: string;
  projectScope: string;
  limit: number;
  maxJobDetailFetches: number;
  syncedAt: string;
  deadlineMs?: number;
  existingExecutionsByRunId?: Map<string, ReleaseExecutionRecord>;
  existingAttemptsByRunId?: Map<string, ReleaseAttemptRecord[]>;
  existingEventsByRunId?: Map<string, ReleaseEventRecord[]>;
  config?: Pick<ReleaseConfig, 'reliability'>;
  fetchFn?: ReliabilityFetchFn;
  execGh?: GhApiExecFn;
}): Promise<CollectorBundle> {
  const bundle: CollectorBundle = { executions: [], attempts: [], events: [], warnings: [] };
  const limit = Math.max(1, Math.min(100, input.limit));
  const resolvedToken = await resolveGitHubTokenOnce({ execGh: input.execGh });
  const ghOpts: GitHubClientOpts = {
    fetchFn: input.fetchFn,
    execGh: input.execGh,
    resolvedToken,
  };

  let matchingRuns: GhApiRunItem[] = [];
  let usedWorkflowDiscovery = false;

  try {
    const matchingWorkflows = await listMatchingGitHubWorkflows(
      input.repo,
      input.config,
      ghOpts,
    );
    usedWorkflowDiscovery = true;

    const perWorkflowLimit = Math.min(20, Math.max(5, limit));
    const deduped = new Map<number, GhApiRunItem>();

    const wfResults = await mapWithConcurrency(
      matchingWorkflows,
      GITHUB_SYNC_CONCURRENCY,
      async (wf) => {
        try {
          const wfRunsPayload = await fetchGitHubJson<{ workflow_runs?: GhApiRunItem[] }>(
            `/repos/${input.repo}/actions/workflows/${wf.id}/runs?per_page=${perWorkflowLimit}`,
            ghOpts,
          );
          const wfRuns = Array.isArray(wfRunsPayload.workflow_runs)
            ? wfRunsPayload.workflow_runs
            : [];
          return { wf, wfRuns, warning: null as string | null };
        } catch (err) {
          return {
            wf,
            wfRuns: [] as GhApiRunItem[],
            warning: `GitHub Actions runs fetch failed for workflow ${wf.id}: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`,
          };
        }
      },
    );

    for (const res of wfResults) {
      if (res.warning) {
        bundle.warnings.push(res.warning);
        continue;
      }
      for (const run of res.wfRuns) {
        if (!deduped.has(run.id)) {
          deduped.set(run.id, {
            ...run,
            name: run.name ?? res.wf.name,
            path: run.path ?? res.wf.path,
          });
        }
      }
    }

    matchingRuns = [...deduped.values()]
      .sort(compareRunsNewestFirst)
      .slice(0, limit);
  } catch (err) {
    bundle.warnings.push(
      `GitHub Actions workflows discovery failed, falling back to repo-wide runs: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`,
    );
  }

  if (!usedWorkflowDiscovery) {
    let runs: GhApiRunItem[] = [];
    try {
      const payload = await fetchGitHubJson<{ workflow_runs?: GhApiRunItem[] }>(
        `/repos/${input.repo}/actions/runs?per_page=${limit}`,
        ghOpts,
      );
      runs = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];
    } catch (err) {
      bundle.warnings.push(
        `GitHub Actions runs fetch failed: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`,
      );
      return bundle;
    }

    matchingRuns = runs
      .filter((run) =>
        isReleaseRelatedWorkflow(run.name ?? '', run.path ?? '', input.config),
      )
      .sort(compareRunsNewestFirst)
      .slice(0, limit);
  }

  let jobDetailFetches = 0;
  const maxJobDetailFetches = Math.max(0, input.maxJobDetailFetches);

  // Partition runs into already-complete cached records vs runs needing network hydration.
  const uncachedRuns: GhApiRunItem[] = [];
  const attemptRequests: Array<{ run: GhApiRunItem; externalRunId: string; attemptNum: number }> = [];
  for (const run of matchingRuns) {
    const externalRunId = String(run.id);
    const maxAttempt = Math.max(1, run.run_attempt ?? 1);
    const latestOutcome = mapGhOutcome(run.status, run.conclusion);
    const existingExec = input.existingExecutionsByRunId?.get(externalRunId);
    const existingAttempts = input.existingAttemptsByRunId?.get(externalRunId) ?? [];
    const existingEvents = input.existingEventsByRunId?.get(externalRunId) ?? [];

    const isCachedComplete =
      run.status === 'completed' &&
      existingExec !== undefined &&
      existingExec.attemptCount === maxAttempt &&
      existingExec.finalOutcome === latestOutcome &&
      existingExec.finalOutcome !== 'in_progress' &&
      existingAttempts.length >= maxAttempt &&
      existingAttempts.every((att) => att.status === 'completed');

    if (isCachedComplete) {
      const workflowName = run.name ?? run.path ?? existingExec.workflow ?? 'workflow';
      const workflowPath = run.path ?? '';
      const displayTitle = run.display_title ?? workflowName;
      const meta = resolveWorkflowMeta(workflowName, workflowPath, displayTitle, input.config);
      bundle.executions.push({
        ...existingExec,
        operation: meta.operation,
        track: meta.track,
        channel: meta.channel,
        isRollback: meta.operation === 'rollback',
        syncedAt: input.syncedAt,
      });
      for (const att of existingAttempts) {
        bundle.attempts.push({ ...att, syncedAt: input.syncedAt });
      }
      for (const evt of existingEvents) {
        bundle.events.push({ ...evt, syncedAt: input.syncedAt });
      }
      continue;
    }

    uncachedRuns.push(run);
    for (let attemptNum = 1; attemptNum < maxAttempt; attemptNum++) {
      attemptRequests.push({ run, externalRunId, attemptNum });
    }
  }

  const fetchedAttemptMap = new Map<string, GhApiRunItem[]>();
  const attemptFetchResults = await mapWithConcurrency(
    attemptRequests,
    GITHUB_SYNC_CONCURRENCY,
    async (req) => {
      if (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs) {
        return { externalRunId: req.externalRunId, item: null, warning: null };
      }
      try {
        const attPayload = await fetchGitHubJson<GhApiRunItem>(
          `/repos/${input.repo}/actions/runs/${req.externalRunId}/attempts/${req.attemptNum}`,
          ghOpts,
        );
        if (attPayload && typeof attPayload === 'object') {
          return {
            externalRunId: req.externalRunId,
            item: {
              ...attPayload,
              run_attempt: attPayload.run_attempt ?? req.attemptNum,
              created_at: attPayload.created_at || req.run.created_at,
            } as GhApiRunItem,
            warning: null as string | null,
          };
        }
        return { externalRunId: req.externalRunId, item: null, warning: null };
      } catch (err) {
        return {
          externalRunId: req.externalRunId,
          item: null,
          warning: `Could not fetch attempt #${req.attemptNum} for run ${req.externalRunId}: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`,
        };
      }
    },
  );

  for (const res of attemptFetchResults) {
    if (res.warning) {
      bundle.warnings.push(res.warning);
    }
    if (res.item) {
      const list = fetchedAttemptMap.get(res.externalRunId);
      if (list) {
        list.push(res.item);
      } else {
        fetchedAttemptMap.set(res.externalRunId, [res.item]);
      }
    }
  }

  // Build ordered attempt lists per run and queue failed-attempt job detail fetches.
  interface PreparedRun {
    run: GhApiRunItem;
    externalRunId: string;
    workflowName: string;
    meta: { operation: ReleaseOperation; track: ReleaseTrack; channel: ReliabilityChannel };
    version: string | undefined;
    maxAttempt: number;
    attemptItems: GhApiRunItem[];
  }

  const preparedRuns: PreparedRun[] = uncachedRuns.map((run) => {
    const externalRunId = String(run.id);
    const workflowName = run.name ?? run.path ?? 'workflow';
    const workflowPath = run.path ?? '';
    const displayTitle = run.display_title ?? workflowName;
    const meta = resolveWorkflowMeta(workflowName, workflowPath, displayTitle, input.config);
    const version = extractVersion(displayTitle);
    const maxAttempt = Math.max(1, run.run_attempt ?? 1);

    let attemptItems: GhApiRunItem[] = [run];
    if (maxAttempt > 1) {
      const prior = fetchedAttemptMap.get(externalRunId) ?? [];
      attemptItems = [...prior, { ...run, run_attempt: run.run_attempt ?? maxAttempt }].sort(
        (a, b) => (a.run_attempt ?? 1) - (b.run_attempt ?? 1),
      );
    }

    return { run, externalRunId, workflowName, meta, version, maxAttempt, attemptItems };
  });

  const jobRequests: Array<{ key: string; externalRunId: string; attemptNum: number }> = [];
  for (const prep of preparedRuns) {
    for (let idx = 0; idx < prep.attemptItems.length; idx++) {
      const att = prep.attemptItems[idx]!;
      const attemptNum = att.run_attempt ?? idx + 1;
      const outcome = mapGhOutcome(att.status, att.conclusion);
      const failed = outcome === 'failure' || outcome === 'timed_out' || outcome === 'cancelled';
      if (failed && jobDetailFetches < maxJobDetailFetches) {
        jobDetailFetches++;
        jobRequests.push({
          key: `${prep.externalRunId}:${attemptNum}`,
          externalRunId: prep.externalRunId,
          attemptNum,
        });
      }
    }
  }

  const failedJobsByAttempt = new Map<string, ReliabilityFailureJobSignal[]>();
  let budgetExhausted = false;
  const jobFetchResults = await mapWithConcurrency(
    jobRequests,
    GITHUB_SYNC_CONCURRENCY,
    async (req) => {
      if (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs) {
        budgetExhausted = true;
        return { key: req.key, failedJobs: null as ReliabilityFailureJobSignal[] | null, warning: null as string | null };
      }
      try {
        const jobsPayload = await fetchGitHubJson<{ jobs?: GhApiJobItem[] }>(
          `/repos/${input.repo}/actions/runs/${req.externalRunId}/attempts/${req.attemptNum}/jobs?per_page=100`,
          ghOpts,
        );
        const jobs = Array.isArray(jobsPayload.jobs) ? jobsPayload.jobs : [];
        const failedJobs: ReliabilityFailureJobSignal[] = jobs
          .filter((job) => Boolean(job.conclusion && FAILED_JOB_CONCLUSIONS.has(job.conclusion)))
          .map((job) => {
            const steps = Array.isArray(job.steps) ? job.steps : [];
            const failedStep = steps.find(
              (step) => Boolean(step.conclusion && FAILED_JOB_CONCLUSIONS.has(step.conclusion)),
            );
            return {
              name: job.name ?? 'job',
              conclusion: job.conclusion ?? null,
              stepsCount: steps.length,
              ...(failedStep?.name ? { failedStepName: failedStep.name } : {}),
            };
          });
        return { key: req.key, failedJobs, warning: null as string | null };
      } catch (err) {
        return {
          key: req.key,
          failedJobs: [] as ReliabilityFailureJobSignal[],
          warning: `Could not fetch jobs for run ${req.externalRunId} attempt #${req.attemptNum}: ${redactAndTruncateSummary(err instanceof Error ? err.message : String(err))}`,
        };
      }
    },
  );

  if (budgetExhausted) {
    bundle.warnings.push('Reached sync time budget; remaining failed run job details will backfill on next sync.');
  }

  for (const res of jobFetchResults) {
    if (res.warning) {
      bundle.warnings.push(res.warning);
    } else if (res.failedJobs !== null) {
      failedJobsByAttempt.set(res.key, res.failedJobs);
    }
  }

  for (const prep of preparedRuns) {
    const { run, externalRunId, workflowName, meta, version, maxAttempt, attemptItems } = prep;

    const executionId = buildExecutionKey({
      projectScope: input.projectScope,
      provider: 'github-actions',
      repo: input.repo,
      externalRunId,
    });

    const finalItem = attemptItems[attemptItems.length - 1]!;
    const finalItemOutcome = mapGhOutcome(finalItem.status, finalItem.conclusion);

    const normalizedAttempts: ReleaseAttemptRecord[] = [];
    for (let idx = 0; idx < attemptItems.length; idx++) {
      const att = attemptItems[idx]!;
      const attemptNum = att.run_attempt ?? idx + 1;
      const outcome = mapGhOutcome(att.status, att.conclusion);
      const startedAt = att.run_started_at || att.created_at || run.created_at;
      const completedAt = att.status === 'completed' ? att.updated_at || startedAt : undefined;
      const durationMs = computeDurationMs(startedAt, completedAt);
      const failed = outcome === 'failure' || outcome === 'timed_out' || outcome === 'cancelled';

      const failedJobs = failed
        ? failedJobsByAttempt.get(`${externalRunId}:${attemptNum}`) ?? []
        : [];
      let errorSummary = '';
      if (failed) {
        const zeroStepJob = failedJobs.find((job) => job.stepsCount === 0);
        const primaryJob = zeroStepJob ?? failedJobs[0];
        if (primaryJob) {
          errorSummary =
            primaryJob.stepsCount === 0
              ? `${primaryJob.name} (0 steps — runner starvation)`
              : primaryJob.failedStepName
                ? `${primaryJob.name}: ${primaryJob.failedStepName}`
                : `${primaryJob.name}: ${primaryJob.conclusion ?? outcome}`;
        } else {
          errorSummary =
            outcome === 'timed_out'
              ? `Workflow timed out (${workflowName}, attempt ${attemptNum})`
              : `Workflow ${outcome} (${workflowName}, attempt ${attemptNum})`;
        }
      }

      const recoveredOnLaterAttempt =
        attemptNum < maxAttempt && finalItemOutcome === 'success';
      const classification = failed
        ? classifyReliabilityFailure({
            error: errorSummary,
            failedJobs,
            recoveredOnLaterAttempt,
          })
        : undefined;

      const attemptRunUrl = buildAttemptRunUrl(att.html_url, run.html_url, attemptNum);

      normalizedAttempts.push({
        attemptId: buildAttemptKey({
          projectScope: input.projectScope,
          provider: 'github-actions',
          repo: input.repo,
          externalRunId,
          attempt: attemptNum,
        }),
        executionId,
        projectScope: input.projectScope,
        provider: 'github-actions',
        repo: input.repo,
        externalRunId,
        attempt: attemptNum,
        status: att.status,
        outcome,
        startedAt,
        ...(completedAt ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(attemptRunUrl ? { runUrl: attemptRunUrl } : {}),
        ...(classification
          ? {
              failureClass: classification.failureClass,
              failureRule: classification.rule,
              failureSummary: classification.summary,
            }
          : {}),
        classifierVersion: RELIABILITY_CLASSIFIER_VERSION,
        syncedAt: input.syncedAt,
      });
    }

    const firstAttempt = normalizedAttempts[0]!;
    const finalAttempt = normalizedAttempts[normalizedAttempts.length - 1]!;
    const firstFailed =
      firstAttempt.outcome === 'failure' ||
      firstAttempt.outcome === 'timed_out' ||
      firstAttempt.outcome === 'cancelled';
    const recoveredOnRetry =
      normalizedAttempts.length > 1 && firstFailed && finalAttempt.outcome === 'success';
    const totalDurationMs = computeDurationMs(firstAttempt.startedAt, finalAttempt.completedAt);
    const failedAttemptForClass = normalizedAttempts.find((a) => Boolean(a.failureClass));

    bundle.executions.push({
      executionId,
      projectScope: input.projectScope,
      provider: 'github-actions',
      repo: input.repo,
      externalRunId,
      workflow: workflowName,
      operation: meta.operation,
      track: meta.track,
      channel: meta.channel,
      ...(version ? { version } : {}),
      ...(run.head_sha && run.head_sha.length >= 7 ? { commitSha: run.head_sha } : {}),
      ...(run.html_url ? { runUrl: run.html_url } : {}),
      startedAt: firstAttempt.startedAt,
      ...(finalAttempt.completedAt ? { completedAt: finalAttempt.completedAt } : {}),
      ...(totalDurationMs !== undefined ? { durationMs: totalDurationMs } : {}),
      attemptCount: normalizedAttempts.length,
      firstAttemptOutcome: firstAttempt.outcome,
      finalOutcome: finalAttempt.outcome,
      recoveredOnRetry,
      isRollback: meta.operation === 'rollback',
      ...(failedAttemptForClass?.failureClass ? { failureClass: failedAttemptForClass.failureClass } : {}),
      ...(failedAttemptForClass?.failureSummary ? { failureSummary: failedAttemptForClass.failureSummary } : {}),
      syncedAt: input.syncedAt,
    });

    bundle.attempts.push(...normalizedAttempts);

    for (const att of normalizedAttempts) {
      if (att.attempt > 1) {
        bundle.events.push({
          eventId: buildEventKey({
            projectScope: input.projectScope,
            provider: 'github-actions',
            repo: input.repo,
            externalRunId,
            attempt: att.attempt,
            kind: 'retried',
            occurredAt: att.startedAt,
          }),
          executionId,
          projectScope: input.projectScope,
          provider: 'github-actions',
          repo: input.repo,
          externalRunId,
          attempt: att.attempt,
          kind: 'retried',
          occurredAt: att.startedAt,
          summary: redactAndTruncateSummary(`Retry attempt #${att.attempt} started for ${workflowName}`),
          syncedAt: input.syncedAt,
        });
      }
      if (att.outcome === 'failure' || att.outcome === 'timed_out' || att.outcome === 'cancelled') {
        const occurredAt = att.completedAt || att.startedAt;
        const kind = att.attempt < normalizedAttempts.length ? 'attempt_failed' : att.outcome === 'cancelled' ? 'cancelled' : 'failed';
        bundle.events.push({
          eventId: buildEventKey({
            projectScope: input.projectScope,
            provider: 'github-actions',
            repo: input.repo,
            externalRunId,
            attempt: att.attempt,
            kind,
            occurredAt,
          }),
          executionId,
          projectScope: input.projectScope,
          provider: 'github-actions',
          repo: input.repo,
          externalRunId,
          attempt: att.attempt,
          kind,
          occurredAt,
          summary: redactAndTruncateSummary(att.failureSummary || `Attempt #${att.attempt} ${att.outcome}`),
          syncedAt: input.syncedAt,
        });
      } else if (att.outcome === 'success' && att.completedAt) {
        bundle.events.push({
          eventId: buildEventKey({
            projectScope: input.projectScope,
            provider: 'github-actions',
            repo: input.repo,
            externalRunId,
            attempt: att.attempt,
            kind: 'succeeded',
            occurredAt: att.completedAt,
          }),
          executionId,
          projectScope: input.projectScope,
          provider: 'github-actions',
          repo: input.repo,
          externalRunId,
          attempt: att.attempt,
          kind: 'succeeded',
          occurredAt: att.completedAt,
          summary: redactAndTruncateSummary(
            att.attempt > 1
              ? `Recovered on attempt #${att.attempt}`
              : `Completed on first attempt`,
          ),
          syncedAt: input.syncedAt,
        });
      }
    }
  }

  return bundle;
}

export async function syncReleaseReliability(
  input: SyncReleaseReliabilityInput,
  storeOpts: ReliabilityStoreOptions,
): Promise<ReliabilitySyncResponse> {
  const syncedAt = (input.now ?? new Date()).toISOString();
  const projectScope = input.scope ?? 'root';
  const effective = resolveEffectiveReleaseSettings(storeOpts.repoRoot, input.config);
  const effectiveConfig = toReleaseConfigOverlay(effective.settings, input.config as ReleaseConfig | undefined);
  const resolvedRepo = await resolveReliabilityRepo({
    repoRoot: storeOpts.repoRoot,
    explicitRepo: input.repo,
    config: effectiveConfig,
    execGit: input.execGit,
  });

  // Fail-honest: never fall back to registry-cache.json when documentDatabase is absent.
  const db = resolveReliabilityDb(storeOpts);
  if (!db) {
    return {
      ok: false,
      storageStatus: 'unavailable',
      healthState: 'degraded',
      syncedAt,
      repo: resolvedRepo,
      executionsSynced: 0,
      attemptsSynced: 0,
      eventsSynced: 0,
      warnings: [
        'documentDatabase is unavailable; reliability ledger was not persisted and no file-cache fallback was used.',
      ],
    };
  }

  const repoLabel = resolvedRepo ?? 'local';
  const existingLedger = await listReliabilityLedger(storeOpts, {
    scope: projectScope,
    limit: 2000,
  });
  const existingExecutionsByRunId = new Map<string, ReleaseExecutionRecord>();
  const existingAttemptsByRunId = new Map<string, ReleaseAttemptRecord[]>();
  const existingEventsByRunId = new Map<string, ReleaseEventRecord[]>();
  for (const exec of existingLedger.executions) {
    if (exec.provider === 'github-actions' && exec.repo === repoLabel) {
      existingExecutionsByRunId.set(exec.externalRunId, exec);
    }
  }
  for (const att of existingLedger.attempts) {
    if (att.provider === 'github-actions' && att.repo === repoLabel) {
      const list = existingAttemptsByRunId.get(att.externalRunId);
      if (list) {
        list.push(att);
      } else {
        existingAttemptsByRunId.set(att.externalRunId, [att]);
      }
    }
  }
  for (const evt of existingLedger.events) {
    if (evt.provider === 'github-actions' && evt.repo === repoLabel) {
      const list = existingEventsByRunId.get(evt.externalRunId);
      if (list) {
        list.push(evt);
      } else {
        existingEventsByRunId.set(evt.externalRunId, [evt]);
      }
    }
  }

  const deadlineMs =
    input.timeBudgetMs && input.timeBudgetMs > 0
      ? Date.now() + input.timeBudgetMs
      : undefined;

  const localHistory = collectLocalHistory(storeOpts.repoRoot, input.scope, repoLabel, syncedAt);
  const localTrains = collectLocalTrains(storeOpts.repoRoot, projectScope, repoLabel, syncedAt);
  const warnings = [...localHistory.warnings, ...localTrains.warnings];

  let ghBundle: CollectorBundle = { executions: [], attempts: [], events: [], warnings: [] };
  if (resolvedRepo) {
    ghBundle = await collectGitHubActionsAttempts({
      repo: resolvedRepo,
      projectScope,
      limit: input.limit ?? effective.settings.reliability.maxSyncRuns,
      maxJobDetailFetches: effective.settings.reliability.maxJobDetailFetches,
      syncedAt,
      deadlineMs,
      existingExecutionsByRunId,
      existingAttemptsByRunId,
      existingEventsByRunId,
      config: effectiveConfig,
      fetchFn: input.fetchFn,
      execGh: input.execGh,
    });
    warnings.push(...ghBundle.warnings);
  } else {
    warnings.push('No GitHub repository configured or detected from git origin; synced local release artifacts only.');
  }

  const allExecutions = [...localHistory.executions, ...localTrains.executions, ...ghBundle.executions];
  const allAttempts = [...localHistory.attempts, ...localTrains.attempts, ...ghBundle.attempts];
  const allEvents = [...localHistory.events, ...localTrains.events, ...ghBundle.events];

  const [execRes, attRes, evtRes] = await Promise.all([
    upsertReleaseExecutions(storeOpts, allExecutions),
    upsertReleaseAttempts(storeOpts, allAttempts),
    upsertReleaseEvents(storeOpts, allEvents),
  ]);

  return {
    ok: true,
    storageStatus: 'available',
    healthState: execRes.count < effective.settings.reliability.minSampleSize ? 'insufficient-data' : 'ok',
    syncedAt,
    repo: resolvedRepo,
    executionsSynced: execRes.count,
    attemptsSynced: attRes.count,
    eventsSynced: evtRes.count,
    warnings,
  };
}
