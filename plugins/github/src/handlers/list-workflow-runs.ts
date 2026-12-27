import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { ListWorkflowRunsInput, ListWorkflowRunsOutput } from '../contracts/index.js'
import { buildGithubHeaders } from '../lib/token.js'
import {
  buildGithubHttpError,
  mapWorkflowRunSummary,
  type GitHubWorkflowRunRaw,
} from '../lib/workflow-runs.js'

export default defineHandler<unknown, ListWorkflowRunsInput, ListWorkflowRunsOutput>({
  async execute(ctx, input) {
    try {
      const {
        owner,
        repo,
        workflow,
        branch,
        status,
        event,
        created,
        perPage,
        page,
        token,
        useReleaseBot,
        allowCliFallback,
      } = input

      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        allowCliFallback,
        fetch: ctx.runtime.fetch,
      })

      const basePath = workflow
        ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs`
        : `/repos/${owner}/${repo}/actions/runs`

      const params = new URLSearchParams()
      if (branch) { params.set('branch', branch) }
      if (status) { params.set('status', status) }
      if (event) { params.set('event', event) }
      if (created) { params.set('created', created) }
      if (perPage !== undefined) { params.set('per_page', String(perPage)) }
      if (page !== undefined) { params.set('page', String(page)) }

      const query = params.toString()
      const url = query
        ? `https://api.github.com${basePath}?${query}`
        : `https://api.github.com${basePath}`

      const res = await ctx.runtime.fetch(url, { headers: hdrs })
      if (!res.ok) {
        throw await buildGithubHttpError(res)
      }

      const body = await res.json() as {
        total_count?: number
        workflow_runs?: GitHubWorkflowRunRaw[]
      }

      return {
        totalCount: body.total_count ?? 0,
        runs: (body.workflow_runs ?? []).map(mapWorkflowRunSummary),
      }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
