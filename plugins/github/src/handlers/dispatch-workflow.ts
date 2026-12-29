import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { DispatchWorkflowInput, DispatchWorkflowOutput } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders, type FetchLike } from '../lib/token.js'
import { buildGithubHttpError } from '../lib/workflow-runs.js'

interface WorkflowRunDispatchReceipt {
  workflow_run_id?: unknown
  run_url?: unknown
  html_url?: unknown
}

async function parseDispatchReceipt(
  res: Response,
  workflow: string,
  ref: string,
): Promise<DispatchWorkflowOutput | undefined> {
  if (res.status !== 200) {
    return undefined
  }
  let receipt: WorkflowRunDispatchReceipt | undefined
  try {
    receipt = await res.json() as WorkflowRunDispatchReceipt
  } catch {
    return undefined
  }
  const runId = typeof receipt?.workflow_run_id === 'number'
    ? receipt.workflow_run_id
    : undefined
  const runUrl = typeof receipt?.run_url === 'string' && receipt.run_url.length > 0
    ? receipt.run_url
    : undefined
  const htmlUrl = typeof receipt?.html_url === 'string' && receipt.html_url.length > 0
    ? receipt.html_url
    : undefined
  if (runId === undefined && runUrl === undefined && htmlUrl === undefined) {
    return undefined
  }
  return {
    dispatched: true as const,
    workflow,
    ref,
    ...(runId !== undefined ? { runId } : {}),
    ...(runUrl !== undefined ? { runUrl } : {}),
    ...(htmlUrl !== undefined ? { htmlUrl } : {}),
  }
}

interface WorkflowRunSummary {
  id: number
  html_url: string
  created_at: string
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function pollForWorkflowRun(params: {
  fetch: FetchLike
  runsUrl: string
  headers: Record<string, string>
  dispatchedAt: number
  pollTimeoutMs: number
  pollIntervalMs: number
}): Promise<{ runId: number; runUrl: string } | undefined> {
  const { fetch, runsUrl, headers, dispatchedAt, pollTimeoutMs, pollIntervalMs } = params
  const deadline = Date.now() + pollTimeoutMs

  while (true) {
    const runsRes = await fetch(runsUrl, { headers })
      if (!runsRes.ok) {
        if (runsRes.status === 401 || runsRes.status === 403) {
          throw await buildGithubHttpError(runsRes)
        }
      } else {
      const data = await runsRes.json() as { workflow_runs?: WorkflowRunSummary[] }
      const match = (data.workflow_runs ?? []).find((run) => {
        const createdMs = Date.parse(run.created_at)
        return Number.isFinite(createdMs) && createdMs >= dispatchedAt
      })
      if (match) {
        return { runId: match.id, runUrl: match.html_url }
      }
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return undefined
    }
    await sleep(Math.min(pollIntervalMs, remaining))
  }
}

export default defineHandler<unknown, DispatchWorkflowInput, DispatchWorkflowOutput>({
  async execute(ctx, input) {
    try {
      const {
        owner,
        repo,
        workflow,
        ref,
        inputs,
        waitForRunId = false,
        pollTimeoutMs = 30_000,
        pollIntervalMs = 2_000,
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

      const encodedWorkflow = encodeURIComponent(workflow)
      const dispatchedAt = Date.now() - 5_000

      const payload: Record<string, unknown> = {
        ref,
        return_run_details: true,
      }
      if (inputs && Object.keys(inputs).length > 0) {
        payload.inputs = inputs
      }

      const dispatchRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/actions/workflows/${encodedWorkflow}/dispatches`),
        {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify(payload),
        },
      )
      if (!dispatchRes.ok) {
        throw await buildGithubHttpError(dispatchRes)
      }

      const receipt = await parseDispatchReceipt(dispatchRes, workflow, ref)
      if (receipt) {
        return receipt
      }

      if (!waitForRunId) {
        return { dispatched: true as const, workflow, ref }
      }

      const runsUrl = githubApiUrl(`/repos/${owner}/${repo}/actions/workflows/${encodedWorkflow}/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&per_page=10`)
      const run = await pollForWorkflowRun({
        fetch: ctx.runtime.fetch,
        runsUrl,
        headers: hdrs,
        dispatchedAt,
        pollTimeoutMs,
        pollIntervalMs,
      })

      if (run) {
        return {
          dispatched: true as const,
          workflow,
          ref,
          runId: run.runId,
          runUrl: run.runUrl,
        }
      }

      return { dispatched: true as const, workflow, ref }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
