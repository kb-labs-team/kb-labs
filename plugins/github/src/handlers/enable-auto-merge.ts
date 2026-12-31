import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { EnableAutoMergeInput, EnableAutoMergeOutput, MergeMethod } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders } from '../lib/token.js'

const ENABLE_AUTO_MERGE_MUTATION = `
  mutation EnableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
      pullRequest {
        number
        autoMergeRequest {
          mergeMethod
        }
      }
    }
  }
`

interface GraphQLResponse {
  data?: {
    enablePullRequestAutoMerge?: {
      pullRequest?: {
        number?: number
        autoMergeRequest?: {
          mergeMethod?: MergeMethod
        } | null
      }
    }
  }
  errors?: Array<{ message?: string }>
}

export default defineHandler<unknown, EnableAutoMergeInput, EnableAutoMergeOutput>({
  async execute(ctx, input) {
    try {
      const { owner, repo, prNumber, mergeMethod = 'SQUASH', token, useReleaseBot } = input
      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        fetch: ctx.runtime.fetch,
        json: true,
      })

      const prRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/pulls/${prNumber}`),
        { headers: hdrs },
      )
      if (!prRes.ok) { throw new Error(`GitHub ${prRes.status}: ${await prRes.text()}`) }

      const pr = await prRes.json() as { node_id?: unknown }
      const nodeId = typeof pr.node_id === 'string' ? pr.node_id : ''
      if (!nodeId) {
        throw new Error(`GitHub PR #${prNumber} response missing node_id`)
      }

      const gqlRes = await ctx.runtime.fetch(githubApiUrl('/graphql'), {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          query: ENABLE_AUTO_MERGE_MUTATION,
          variables: {
            pullRequestId: nodeId,
            mergeMethod,
          },
        }),
      })
      if (!gqlRes.ok) { throw new Error(`GitHub GraphQL ${gqlRes.status}: ${await gqlRes.text()}`) }

      const gqlBody = await gqlRes.json() as GraphQLResponse
      if (Array.isArray(gqlBody.errors) && gqlBody.errors.length > 0) {
        const message = gqlBody.errors
          .map((e) => e.message ?? 'Unknown GraphQL error')
          .join('; ')
        throw new Error(`GitHub GraphQL error: ${message}`)
      }

      const autoMerge = gqlBody.data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest
      return {
        prNumber,
        enabled: Boolean(autoMerge),
        mergeMethod: autoMerge?.mergeMethod ?? mergeMethod,
        nodeId,
      }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
