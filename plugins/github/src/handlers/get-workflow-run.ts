import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { GetWorkflowRunInput, GetWorkflowRunOutput, WorkflowRunJob } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders, redactFailureSummary } from '../lib/token.js'
import {
  buildGithubHttpError,
  computeDurationMs,
  computeQueueMs,
  isFailingConclusion,
  type GitHubJobRaw,
  type GitHubWorkflowRunRaw,
} from '../lib/workflow-runs.js'

function mapJob(job: GitHubJobRaw): WorkflowRunJob {
  const steps = Array.isArray(job.steps) ? job.steps : []
  const failedStep = steps.find((step) => isFailingConclusion(step.conclusion))
  const failedStepName = failedStep?.name
    ? redactFailureSummary(failedStep.name, 240)
    : undefined

  return {
    id: job.id,
    name: job.name ?? '',
    status: job.status ?? '',
    conclusion: job.conclusion ?? null,
    startedAt: job.started_at ?? null,
    completedAt: job.completed_at ?? null,
    stepsCount: steps.length,
    ...(failedStepName ? { failedStepName } : {}),
  }
}

function buildFailureSummary(
  runConclusion: string | null,
  jobs: WorkflowRunJob[],
): string | undefined {
  const failingJobs = jobs.filter((job) => isFailingConclusion(job.conclusion))
  if (failingJobs.length > 0) {
    const parts = failingJobs.map((job) => (
      job.failedStepName ? `${job.name}: ${job.failedStepName}` : `${job.name} (${job.conclusion})`
    ))
    return redactFailureSummary(parts.join('; '), 240)
  }
  if (isFailingConclusion(runConclusion)) {
    return redactFailureSummary(`Run ${runConclusion}`, 240)
  }
  return undefined
}

export default defineHandler<unknown, GetWorkflowRunInput, GetWorkflowRunOutput>({
  async execute(ctx, input) {
    try {
      const { owner, repo, runId, attempt, token, useReleaseBot, allowCliFallback } = input
      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        allowCliFallback,
        fetch: ctx.runtime.fetch,
      })

      const runRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/actions/runs/${runId}`),
        { headers: hdrs },
      )
      if (!runRes.ok) {
        throw await buildGithubHttpError(runRes)
      }
      const run = await runRes.json() as GitHubWorkflowRunRaw
      const targetAttempt = attempt ?? run.run_attempt ?? 1

      const jobsRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/actions/runs/${runId}/attempts/${targetAttempt}/jobs?per_page=100`),
        { headers: hdrs },
      )
      if (!jobsRes.ok) {
        throw await buildGithubHttpError(jobsRes)
      }
      const jobsBody = await jobsRes.json() as { jobs?: GitHubJobRaw[] }
      const jobs = (jobsBody.jobs ?? []).map(mapJob)

      const createdAt = run.created_at ?? ''
      const runStartedAt = run.run_started_at ?? null
      const updatedAt = run.updated_at ?? ''
      const status = run.status ?? ''
      const conclusion = run.conclusion ?? null
      const failureSummary = buildFailureSummary(conclusion, jobs)

      return {
        runId: run.id,
        name: run.name ?? '',
        workflowId: run.workflow_id ?? 0,
        path: run.path ?? '',
        branch: run.head_branch ?? '',
        headSha: run.head_sha ?? '',
        runNumber: run.run_number ?? 0,
        attempt: targetAttempt,
        status,
        conclusion,
        htmlUrl: run.html_url ?? '',
        createdAt,
        runStartedAt,
        updatedAt,
        queueMs: computeQueueMs(createdAt, runStartedAt),
        durationMs: computeDurationMs(status, runStartedAt, updatedAt),
        jobs,
        ...(failureSummary ? { failureSummary } : {}),
      }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
