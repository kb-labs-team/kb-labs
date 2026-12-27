import { redactFailureSummary } from './token.js'

export interface GitHubStepRaw {
  name?: string
  conclusion?: string | null
}

export interface GitHubJobRaw {
  id: number
  name?: string
  status?: string
  conclusion?: string | null
  started_at?: string | null
  completed_at?: string | null
  steps?: GitHubStepRaw[]
}

export interface GitHubWorkflowRunRaw {
  id: number
  name?: string
  workflow_id?: number
  path?: string
  head_branch?: string | null
  head_sha?: string
  run_number?: number
  run_attempt?: number
  event?: string
  status?: string
  conclusion?: string | null
  html_url?: string
  created_at?: string
  run_started_at?: string | null
  updated_at?: string
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled'])

export function isFailingConclusion(conclusion: string | null | undefined): boolean {
  return typeof conclusion === 'string' && FAILING_CONCLUSIONS.has(conclusion)
}

export function computeQueueMs(
  createdAt: string | null | undefined,
  runStartedAt: string | null | undefined,
): number | null {
  if (!createdAt || !runStartedAt) { return null }
  const createdMs = Date.parse(createdAt)
  const startedMs = Date.parse(runStartedAt)
  if (!Number.isFinite(createdMs) || !Number.isFinite(startedMs)) { return null }
  return Math.max(0, startedMs - createdMs)
}

export function computeDurationMs(
  status: string | null | undefined,
  runStartedAt: string | null | undefined,
  updatedAt: string | null | undefined,
): number | null {
  if (status !== 'completed' || !runStartedAt || !updatedAt) { return null }
  const startedMs = Date.parse(runStartedAt)
  const updatedMs = Date.parse(updatedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(updatedMs)) { return null }
  return Math.max(0, updatedMs - startedMs)
}

export function mapWorkflowRunSummary(run: GitHubWorkflowRunRaw) {
  const createdAt = run.created_at ?? ''
  const runStartedAt = run.run_started_at ?? null
  const updatedAt = run.updated_at ?? ''
  const status = run.status ?? ''
  return {
    runId: run.id,
    name: run.name ?? '',
    workflowId: run.workflow_id ?? 0,
    path: run.path ?? '',
    branch: run.head_branch ?? '',
    headSha: run.head_sha ?? '',
    runNumber: run.run_number ?? 0,
    attempt: run.run_attempt ?? 1,
    event: run.event ?? '',
    status,
    conclusion: run.conclusion ?? null,
    htmlUrl: run.html_url ?? '',
    createdAt,
    runStartedAt,
    updatedAt,
    queueMs: computeQueueMs(createdAt, runStartedAt),
    durationMs: computeDurationMs(status, runStartedAt, updatedAt),
  }
}

export async function buildGithubHttpError(res: Response): Promise<Error> {
  let detail = ''
  try {
    detail = redactFailureSummary(await res.text(), 240)
  } catch {
    detail = ''
  }
  return new Error(detail ? `GitHub ${res.status}: ${detail}` : `GitHub ${res.status}`)
}

export function matchesEligibleJob(jobName: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern.endsWith('*')) {
      return jobName.startsWith(pattern.slice(0, -1))
    }
    return jobName === pattern
  })
}
