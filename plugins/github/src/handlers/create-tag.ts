import { defineHandler, rethrowForRest } from '@kb-labs/sdk'
import type { CreateTagInput, CreateTagOutput } from '../contracts/index.js'
import { githubApiUrl } from '../lib/api-url.js'
import { buildGithubHeaders } from '../lib/token.js'

export default defineHandler<unknown, CreateTagInput, CreateTagOutput>({
  async execute(ctx, input) {
    try {
      const { owner, repo, tagName, sha, message, annotated, token, useReleaseBot } = input
      const isAnnotated = annotated ?? Boolean(message)
      const ref = `refs/tags/${tagName}`
      const hdrs = await buildGithubHeaders({
        token,
        useReleaseBot,
        fetch: ctx.runtime.fetch,
        json: true,
      })

      let targetSha = sha
      if (isAnnotated) {
        const tagRes = await ctx.runtime.fetch(
          githubApiUrl(`/repos/${owner}/${repo}/git/tags`),
          {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({
              tag: tagName,
              message: message ?? tagName,
              object: sha,
              type: 'commit',
            }),
          },
        )
        if (!tagRes.ok) { throw new Error(`GitHub ${tagRes.status}: ${await tagRes.text()}`) }
        const tagObj = await tagRes.json() as { sha: string }
        targetSha = tagObj.sha
      }

      const refRes = await ctx.runtime.fetch(
        githubApiUrl(`/repos/${owner}/${repo}/git/refs`),
        {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ ref, sha: targetSha }),
        },
      )
      if (!refRes.ok) { throw new Error(`GitHub ${refRes.status}: ${await refRes.text()}`) }

      return {
        tagName,
        sha: targetSha,
        ref,
        annotated: isAnnotated,
        url: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
      }
    } catch (err) {
      rethrowForRest(err)
    }
  },
})
