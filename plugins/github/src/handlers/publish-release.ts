import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { PublishReleaseInput, PublishReleaseOutput } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders } from '../lib/token.js'

interface GitHubReleaseResponse {
  id: number
  tag_name: string
  url: string
  html_url: string
}

function buildReleasePayload(input: PublishReleaseInput, includeGenerateNotes: boolean): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    tag_name: input.tagName,
    draft: input.draft ?? false,
    prerelease: input.prerelease ?? false,
  }
  if (input.name !== undefined) { payload.name = input.name }
  if (input.body !== undefined) { payload.body = input.body }
  if (input.targetCommitish !== undefined) { payload.target_commitish = input.targetCommitish }
  if (includeGenerateNotes) {
    payload.generate_release_notes = input.generateReleaseNotes ?? false
  }
  return payload
}

export default defineHandler<unknown, PublishReleaseInput, PublishReleaseOutput>({
  async execute(ctx, input) {
    try {
      const { owner, repo, tagName, updateIfExists = false, token, useReleaseBot } = input
      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        fetch: ctx.runtime.fetch,
        json: true,
      })

      const createRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/releases`),
        {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify(buildReleasePayload(input, true)),
        },
      )

      if (createRes.ok) {
        const release = await createRes.json() as GitHubReleaseResponse
        return {
          releaseId: release.id,
          tagName: release.tag_name,
          url: release.url,
          htmlUrl: release.html_url,
          updated: false,
        }
      }

      if (createRes.status === 422 && updateIfExists) {
        const existingRes = await ctx.runtime.fetch(
          githubApiUrl(`/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tagName)}`),
          { headers: hdrs },
        )
        if (!existingRes.ok) {
          throw new Error(`GitHub ${existingRes.status}: ${await existingRes.text()}`)
        }
        const existing = await existingRes.json() as GitHubReleaseResponse

        const patchRes = await ctx.runtime.fetch(
          githubApiUrl(`/repos/${owner}/${repo}/releases/${existing.id}`),
          {
            method: 'PATCH',
            headers: hdrs,
            body: JSON.stringify(buildReleasePayload(input, false)),
          },
        )
        if (!patchRes.ok) {
          throw new Error(`GitHub ${patchRes.status}: ${await patchRes.text()}`)
        }

        const updated = await patchRes.json() as GitHubReleaseResponse
        return {
          releaseId: updated.id,
          tagName: updated.tag_name,
          url: updated.url,
          htmlUrl: updated.html_url,
          updated: true,
        }
      }

      throw new Error(`GitHub ${createRes.status}: ${await createRes.text()}`)
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
