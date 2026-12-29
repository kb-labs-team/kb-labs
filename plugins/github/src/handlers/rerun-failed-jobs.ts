import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { RerunFailedJobsInput, RerunFailedJobsOutput } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders, redactFailureSummary } from '../lib/token.js'
import {
  buildGithubHttpError,
  isFailingConclusion,
  matchesEligibleJob,
  type GitHubJobRaw,
  type GitHubWorkflowRunRaw,
} from '../lib/workflow-runs.js'

export default defineHandler<unknown, RerunFailedJobsInput, RerunFailedJobsOutput>({
  async execute(ctx, input) {
    try {
      const {
        owner,
        repo,
        runId,
        attempt,
        eligibleJobs,
        enableDebugLogging = false,
        token,
        useReleaseBot,
        allowCliFallback,
      } = input

      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        allowCliFallback,
        fetch: ctx.runtime.fetch,
        json: true,
      })

      let targetAttempt = attempt
      if (targetAttempt === undefined) {
        const runRes = await ctx.runtime.fetch(
          githubApiUrl(`/repos/${owner}/${repo}/actions/runs/${runId}`),
          { headers: hdrs },
        )
        if (!runRes.ok) {
          throw await buildGithubHttpError(runRes)
        }
        const run = await runRes.json() as GitHubWorkflowRunRaw
        targetAttempt = run.run_attempt ?? 1
      }

      let failedJobs: string[] | undefined
      if (eligibleJobs !== undefined) {
        const jobsRes = await ctx.runtime.fetch(
          githubApiUrl(`/repos/${owner}/${repo}/actions/runs/${runId}/attempts/${targetAttempt}/jobs?per_page=100`),
          { headers: hdrs },
        )
        if (!jobsRes.ok) {
          throw await buildGithubHttpError(jobsRes)
        }
        const jobsBody = await jobsRes.json() as { jobs?: GitHubJobRaw[] }
        failedJobs = (jobsBody.jobs ?? [])
          .filter((job) => isFailingConclusion(job.conclusion))
          .map((job) => job.name ?? '')

        if (failedJobs.length === 0) {
          throw new Error(`Cannot rerun workflow run ${runId} attempt ${targetAttempt}: no failed jobs found`)
        }

        const ineligibleJobs = failedJobs.filter((name) => !matchesEligibleJob(name, eligibleJobs))
        if (ineligibleJobs.length > 0) {
          const summary = redactFailureSummary(ineligibleJobs.join(', '), 240)
          throw new Error(`Cannot rerun workflow run ${runId} attempt ${targetAttempt}: ineligible failed jobs: ${summary}`)
        }
      }

      const rerunRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/actions/runs/${runId}/rerun-failed-jobs`),
        {
          method: 'POST',
          headers: hdrs,
          ...(enableDebugLogging ? { body: JSON.stringify({ enable_debug_logging: true }) } : {}),
        },
      )
      if (!rerunRes.ok) {
        throw await buildGithubHttpError(rerunRes)
      }

      return {
        rerun: true as const,
        runId,
        attempt: targetAttempt,
        ...(failedJobs !== undefined ? { failedJobs } : {}),
      }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
