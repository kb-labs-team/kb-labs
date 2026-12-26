/**
 * Canonical presentation helpers for workflow identities, statuses,
 * short IDs, and durations across all `@kb-labs/workflow-studio` screens.
 */

import type { JobRun, StepRun, WorkflowRun } from '@kb-labs/workflow-contracts';
import { resolveWorkflowDisplayStatus } from '@kb-labs/workflow-contracts/authoring';
import type { TranslateFn } from '../../i18n/messages';

export const TERMINAL_RUN_STATUSES = new Set([
  'success',
  'failed',
  'cancelled',
  'skipped',
  'dlq',
]);

const FAILED_TERMINAL_RUN_STATUSES = new Set(['failed', 'cancelled', 'dlq']);

/**
 * Single canonical short ID representation everywhere in Workflows UI:
 * `#` followed by the first 8 hex/id characters (no trailing ellipsis).
 */
export function formatShortRunId(id: string | null | undefined): string {
  const trimmed = (id ?? '').trim();
  if (!trimmed) {
    return '';
  }
  return `#${trimmed.slice(0, 8)}`;
}

export interface WorkflowIdentityInput {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  source?: string | null;
  pluginId?: string | null;
}

export interface WorkflowIdentity {
  title: string;
  subtitle?: string;
  technicalId?: string;
  sourceBadge?: string;
  version?: string;
  isSystemJob: boolean;
}

const UPPERCASE_WORDS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  ci: 'CI',
  cd: 'CD',
  cli: 'CLI',
  cpu: 'CPU',
  cve: 'CVE',
  dag: 'DAG',
  db: 'DB',
  finops: 'FinOps',
  github: 'GitHub',
  http: 'HTTP',
  https: 'HTTPS',
  id: 'ID',
  json: 'JSON',
  mcp: 'MCP',
  ops: 'Ops',
  pr: 'PR',
  qa: 'QA',
  rc: 'RC',
  rest: 'REST',
  s3: 'S3',
  sha: 'SHA',
  ssh: 'SSH',
  ui: 'UI',
  url: 'URL',
  ux: 'UX',
  yaml: 'YAML',
};

function humanizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^job-/, '')
    .replace(/[-_./:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return raw.trim();
  }
  return cleaned
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (UPPERCASE_WORDS[lower]) {
        return UPPERCASE_WORDS[lower];
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function humanizeScopeBadge(pluginIdOrPkg: string): string {
  const shortPkg = pluginIdOrPkg.replace(/^@[^/]+\//, '').trim();
  if (!shortPkg) {
    return pluginIdOrPkg.trim();
  }
  return humanizeSlug(shortPkg);
}

function stripVersionSuffix(raw: string): { base: string; version?: string } {
  const match = /^(.+)@(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.-]+)?)$/.exec(raw.trim());
  if (!match) {
    return { base: raw.trim() };
  }
  return { base: match[1]!.trim(), version: match[2] };
}

function looksLikeSentence(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 42 && /\s/.test(trimmed);
}

/**
 * Converts raw platform identifiers (e.g. `job-@kb-labs/ops:job:ops-fast-collect@1.0.0`,
 * `plugin:@kb-labs/steward:export-backup`, or long sentence names) into a calm,
 * human-readable title + optional subtitle + source badge.
 */
export function presentWorkflowIdentity(input: WorkflowIdentityInput): WorkflowIdentity {
  const rawName = (input.name ?? '').trim();
  const rawId = (input.id ?? '').trim();
  const rawDesc = (input.description ?? '').trim();
  const rawSource = (input.source ?? '').trim().toLowerCase();

  const candidateForParse = rawId || rawName;
  const { base: parsedBase, version: nameVersion } = stripVersionSuffix(rawName);
  const { base: idBase, version: idVersion } = stripVersionSuffix(candidateForParse);
  const version = nameVersion ?? idVersion;

  const pluginMatch =
    /^(?:job-|plugin:)?(@[^/:]+\/[^/:]+)(?::job:|:|\/)([^@]+)$/i.exec(idBase) ||
    /^(?:job-|plugin:)?(@[^/:]+\/[^/:]+)(?::job:|:|\/)([^@]+)$/i.exec(parsedBase);

  const isSystemJob =
    /^job-@/i.test(idBase) ||
    /^job-@/i.test(parsedBase) ||
    /^plugin:@/i.test(idBase) ||
    /^plugin:@/i.test(parsedBase) ||
    /:job:/i.test(idBase) ||
    /:job:/i.test(parsedBase) ||
    rawSource === 'plugin' ||
    rawSource === 'manifest';

  if (pluginMatch) {
    const pkg = pluginMatch[1]!;
    const actionRaw = pluginMatch[2]!.replace(/^job:/i, '');
    const sourceBadge = humanizeScopeBadge(input.pluginId || pkg);
    const derivedTitle = humanizeSlug(actionRaw);

    let title = derivedTitle;
    let subtitle = rawDesc && rawDesc !== derivedTitle ? rawDesc : undefined;

    // If catalog put a whole English sentence in `name`, promote the slug title
    // and move the sentence down into `subtitle`.
    if (rawName && looksLikeSentence(rawName)) {
      title = derivedTitle;
      subtitle = rawName;
    } else if (
      rawName &&
      !/^(?:job-|plugin:)?@/.test(rawName) &&
      !rawName.includes(':job:') &&
      rawName !== rawId
    ) {
      title = rawName;
      if (rawDesc && rawDesc !== rawName) {
        subtitle = rawDesc;
      }
    }

    const technicalId = rawId || rawName;
    return {
      title,
      subtitle,
      technicalId: technicalId && technicalId !== title ? technicalId : undefined,
      sourceBadge,
      version,
      isSystemJob:
        isSystemJob ||
        /^(?:job-|plugin:)/i.test(rawId) ||
        /^(?:job-|plugin:)/i.test(rawName) ||
        /:job:/i.test(rawId) ||
        /:job:/i.test(rawName),
    };
  }

  // Standalone / project workflow
  const displayName = parsedBase || idBase || rawId || rawName;
  const technicalId = rawId && rawId !== displayName ? rawId : undefined;
  const subtitle = rawDesc && rawDesc !== displayName ? rawDesc : undefined;

  return {
    title: displayName,
    subtitle,
    technicalId,
    sourceBadge: input.pluginId ? humanizeScopeBadge(input.pluginId) : undefined,
    version,
    isSystemJob: false,
  };
}

export interface StepStatusInput {
  status: StepRun['status'];
  metadata?: Record<string, unknown>;
}

export interface JobStatusInput {
  status: JobRun['status'];
  metadata?: Record<string, unknown>;
  steps?: readonly StepStatusInput[];
}

export interface RunStatusInput {
  status: WorkflowRun['status'];
  jobs?: readonly JobStatusInput[];
}

export interface RunDurationInput extends RunStatusInput {
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  queuedAt?: string | null;
  jobs?: ReadonlyArray<JobStatusInput & { startedAt?: string | null; finishedAt?: string | null }>;
}

export type EffectiveRunStatus =
  | WorkflowRun['status']
  | 'waiting_approval'
  | 'waiting_child'
  | 'waiting_event';

export type EffectiveJobStatus = JobRun['status'] | 'waiting_event';

export type EffectiveStepStatus = StepRun['status'] | 'waiting_event';

/**
 * Promotes `waiting_approval` / `waiting_event` / `waiting_child` from child jobs
 * or steps so active runs paused for a human decision or event never claim to be `running`.
 */
export function deriveEffectiveRunStatus(run: RunStatusInput): EffectiveRunStatus {
  if (run.status === 'running') {
    const jobs = Array.isArray(run.jobs) ? run.jobs : [];
    let hasWaitingEvent = false;
    let hasWaitingChild = false;
    for (const job of jobs) {
      if (job.status === 'waiting_approval') {
        return 'waiting_approval';
      }
      const jobDisplay = resolveWorkflowDisplayStatus(job.status, job.metadata);
      if (jobDisplay === 'waiting_event') {
        hasWaitingEvent = true;
      } else if (job.status === 'waiting_child') {
        hasWaitingChild = true;
      }
      for (const step of job.steps ?? []) {
        if (step.status === 'waiting_approval') {
          return 'waiting_approval';
        }
        const stepDisplay = resolveWorkflowDisplayStatus(step.status, step.metadata);
        if (stepDisplay === 'waiting_event') {
          hasWaitingEvent = true;
        } else if (step.status === 'waiting_child') {
          hasWaitingChild = true;
        }
      }
    }
    if (hasWaitingEvent) {
      return 'waiting_event';
    }
    if (hasWaitingChild) {
      return 'waiting_child';
    }
  }
  return run.status;
}

/**
 * Never display unstarted steps of a failed/cancelled run as still `queued`.
 * Returns the canonical persisted `StepRun['status']` union for contract-typed callers.
 */
export function deriveEffectiveStepStatus(
  step: StepStatusInput,
  runStatus: WorkflowRun['status'],
): StepRun['status'] {
  if (FAILED_TERMINAL_RUN_STATUSES.has(runStatus) && step.status === 'queued') {
    return 'cancelled';
  }
  return step.status;
}

/**
 * Resolves a step's display status, promoting `waiting_child` with
 * `metadata.waitReason === 'wait-event'` to `'waiting_event'`.
 */
export function deriveEffectiveStepDisplayStatus(
  step: StepStatusInput,
  runStatus: WorkflowRun['status'],
): EffectiveStepStatus {
  const effective = deriveEffectiveStepStatus(step, runStatus);
  return resolveWorkflowDisplayStatus(effective, step.metadata) === 'waiting_event'
    ? 'waiting_event'
    : effective;
}

/**
 * Reconciles a job's displayed status with its steps and parent run status.
 * Prevents a job with a failed step from displaying a yellow "running" dot.
 */
export function deriveEffectiveJobStatus(
  job: JobStatusInput,
  runStatus: WorkflowRun['status'],
): EffectiveJobStatus {
  const steps = job.steps ?? [];
  if (job.status === 'running' || job.status === 'queued') {
    if (steps.some((step) => step.status === 'failed')) {
      return 'failed';
    }
    if (steps.some((step) => step.status === 'waiting_approval')) {
      return 'waiting_approval';
    }
    if (steps.some((step) => deriveEffectiveStepDisplayStatus(step, runStatus) === 'waiting_event')) {
      return 'waiting_event';
    }
    if (steps.some((step) => step.status === 'waiting_child')) {
      return 'waiting_child';
    }
  }
  if (FAILED_TERMINAL_RUN_STATUSES.has(runStatus) && job.status === 'queued') {
    return 'cancelled';
  }
  if (job.status === 'waiting_child' && resolveWorkflowDisplayStatus(job.status, job.metadata) === 'waiting_event') {
    return 'waiting_event';
  }
  return job.status;
}

/**
 * Computes honest elapsed or final duration for a workflow run.
 * Active/waiting runs always measure from start to `now` (never from `jobs[0].finishedAt`).
 */
export function computeRunDurationMs(
  run: RunDurationInput,
  now: number = Date.now(),
): number | null {
  const effectiveStatus = deriveEffectiveRunStatus(run);
  const isTerminal = TERMINAL_RUN_STATUSES.has(effectiveStatus);
  const startedIso = run.startedAt ?? run.jobs?.[0]?.startedAt ?? run.queuedAt ?? null;
  const startedMs = startedIso ? Date.parse(startedIso) : NaN;

  if (!isTerminal) {
    if (!Number.isFinite(startedMs)) {
      return null;
    }
    return Math.max(0, now - startedMs);
  }

  if (typeof run.durationMs === 'number' && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
    return run.durationMs;
  }
  const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
  if (Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs) {
    return finishedMs - startedMs;
  }
  return null;
}

const STATUS_KEYS: Record<string, { key: string; fallback: string }> = {
  queued: { key: 'workflow.status.queued', fallback: 'Queued' },
  pending: { key: 'workflow.status.pending', fallback: 'Pending' },
  running: { key: 'workflow.status.running', fallback: 'Running' },
  success: { key: 'workflow.status.success', fallback: 'Success' },
  completed: { key: 'workflow.status.completed', fallback: 'Completed' },
  failed: { key: 'workflow.status.failed', fallback: 'Failed' },
  cancelled: { key: 'workflow.status.cancelled', fallback: 'Cancelled' },
  skipped: { key: 'workflow.status.skipped', fallback: 'Skipped' },
  waiting_approval: { key: 'workflow.status.waitingApproval', fallback: 'Waiting for approval' },
  waiting_child: { key: 'workflow.status.waitingChild', fallback: 'Waiting for child' },
  waiting_event: { key: 'workflow.status.waitingEvent', fallback: 'Waiting for event' },
  timed_out: { key: 'workflow.status.timedOut', fallback: 'Timed out' },
  interrupted: { key: 'workflow.status.interrupted', fallback: 'Interrupted' },
  dlq: { key: 'workflow.status.dlqSentence', fallback: 'Dead letter' },
  active: { key: 'workflow.status.active', fallback: 'Active' },
  inactive: { key: 'workflow.status.inactive', fallback: 'Inactive' },
};

export function translateWorkflowStatus(status: string | null | undefined, t: TranslateFn): string {
  const key = (status ?? '').trim().toLowerCase();
  if (!key) {
    return '—';
  }
  const entry = STATUS_KEYS[key];
  if (entry) {
    return t(entry.key, undefined, entry.fallback);
  }
  return key.replaceAll('_', ' ');
}

export function isSystemWorkflowRun(
  run: Pick<WorkflowRun, 'name' | 'trigger'>,
): boolean {
  const identity = presentWorkflowIdentity({ name: run.name });
  return identity.isSystemJob;
}
