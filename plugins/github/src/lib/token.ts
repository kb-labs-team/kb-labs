import { execSync } from 'node:child_process'
import { createSign } from 'node:crypto'
import { useEnv } from '@kb-labs/sdk'
import { githubApiOrigin, githubApiUrl } from './api-url.js'

const TOKEN_EXPIRY_BUFFER_MS = 60_000
const GITHUB_API_VERSION = '2026-03-10'

const SECRET_TOKEN_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]+/g, replacement: '[REDACTED]' },
  { pattern: /\bnpm_[A-Za-z0-9_]+/g, replacement: '[REDACTED]' },
  { pattern: /\bBearer\s+\S+/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bBasic\s+\S+/gi, replacement: 'Basic [REDACTED]' },
]

interface CachedInstallationToken {
  token: string
  expiresAtMs: number
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>

export interface ResolveGithubTokenOptions {
  /** Explicit bearer token override. Highest precedence. */
  token?: string
  /**
   * When true (default for `resolveGithubTokenAsync`), prefer release-bot
   * credentials (`GITHUB_RELEASE_BOT_TOKEN` and GitHub App installation token
   * exchange) before `GITHUB_WORKFLOW_TOKEN`.
   * When false, skip release-bot credentials and use `GITHUB_WORKFLOW_TOKEN`
   * followed by `gh auth token`.
   */
  useReleaseBot?: boolean
  /** Optional fetch implementation (e.g. `ctx.runtime.fetch`). Defaults to `globalThis.fetch`. */
  fetch?: FetchLike
  /**
   * When true (default), fall back to `gh auth token` CLI when no explicit
   * token or environment credential is present.
   * When false, never shell out to `gh` and throw a non-secret error if no
   * explicit token or environment credential is available.
   */
  allowCliFallback?: boolean
}

let ghCliFallbackToken: string | null | undefined
const installationTokenCache = new Map<string, CachedInstallationToken>()

/** Clears cached GitHub CLI and App installation tokens (primarily for tests). */
export function clearGithubTokenCache(): void {
  ghCliFallbackToken = undefined
  installationTokenCache.clear()
}

function normalizePrivateKey(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim()
}

function base64UrlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let result = text
  for (const secret of secrets) {
    if (!secret) { continue }
    result = result.split(secret).join('[REDACTED]')
  }
  return result
}

/**
 * Strips common credential/token patterns from failure text and bounds the
 * resulting summary to at most `maxLen` characters.
 */
export function redactFailureSummary(text: string, maxLen = 240): string {
  if (maxLen <= 0) { return '' }
  let result = text
  for (const { pattern, replacement } of SECRET_TOKEN_PATTERNS) {
    result = result.replace(pattern, replacement)
  }
  result = result.replace(/\s+/g, ' ').trim()
  if (result.length <= maxLen) { return result }
  if (maxLen <= 3) { return result.slice(0, maxLen) }
  return `${result.slice(0, maxLen - 3)}...`
}

function getGhCliToken(): string | undefined {
  if (ghCliFallbackToken === undefined) {
    try {
      ghCliFallbackToken = execSync('gh auth token', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim() || null
    } catch {
      ghCliFallbackToken = null
    }
  }

  return ghCliFallbackToken ?? undefined
}

/**
 * Creates an RS256 JWT for authenticating as a GitHub App.
 * Uses native Node `crypto` with zero external dependencies.
 */
export function createGitHubAppJwt(
  appId: string,
  privateKey: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' })
  const payload = base64UrlJson({
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: appId.trim(),
  })
  const signingInput = `${header}.${payload}`
  const pem = normalizePrivateKey(privateKey)
  try {
    const signature = createSign('RSA-SHA256')
      .update(signingInput)
      .end()
      .sign(pem, 'base64url')
    return `${signingInput}.${signature}`
  } catch {
    throw new Error('Failed to sign GitHub App JWT (check GITHUB_APP_PRIVATE_KEY format)')
  }
}

async function resolveGitHubAppToken(
  appId: string,
  privateKey: string,
  installationId: string,
  fetchFn: FetchLike,
): Promise<string> {
  const cacheKey = `${githubApiOrigin()}|${appId.trim()}:${installationId.trim()}`
  const cached = installationTokenCache.get(cacheKey)
  if (cached && cached.expiresAtMs - Date.now() > TOKEN_EXPIRY_BUFFER_MS) {
    return cached.token
  }

  const jwt = createGitHubAppJwt(appId, privateKey)
  const url = githubApiUrl(`/app/installations/${encodeURIComponent(installationId.trim())}/access_tokens`)

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${jwt}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
    },
  })

  if (!res.ok) {
    let detail = ''
    try {
      const text = await res.text()
      detail = redactSecrets(text, [jwt, privateKey, normalizePrivateKey(privateKey)])
    } catch {
      detail = ''
    }
    const suffix = detail ? `: ${detail.slice(0, 200)}` : ''
    throw new Error(`GitHub App token exchange failed with status ${res.status}${suffix}`)
  }

  const body = await res.json() as { token?: unknown; expires_at?: unknown }
  if (typeof body.token !== 'string' || body.token.length === 0) {
    throw new Error('GitHub App token exchange response missing token')
  }

  const parsedExpiry = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN
  const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 55 * 60_000

  installationTokenCache.set(cacheKey, {
    token: body.token,
    expiresAtMs,
  })

  return body.token
}

/**
 * Synchronously resolves the GitHub token to use for API calls.
 *
 * Precedence: explicit `token` argument > `GITHUB_WORKFLOW_TOKEN` env var >
 * `gh auth token` (the CLI's own cached auth). The env var is not guaranteed
 * to survive a daemon restart if the process that launched it never
 * exported one — falling back to `gh`'s own token avoids every GitHub step
 * failing with a silent 401 in that case. Cached per-process since `gh auth
 * token` shells out and the result doesn't change within a run.
 */
export function resolveGithubToken(
  tokenOrOptions?: string | Pick<ResolveGithubTokenOptions, 'token' | 'allowCliFallback'>,
): string | undefined {
  const options = typeof tokenOrOptions === 'string'
    ? { token: tokenOrOptions }
    : (tokenOrOptions ?? {})
  const { token, allowCliFallback = true } = options

  if (token) { return token }

  const envToken = useEnv('GITHUB_WORKFLOW_TOKEN')
  if (envToken) { return envToken }

  if (!allowCliFallback) {
    throw new Error('GitHub token is missing (CLI fallback disabled; set GITHUB_WORKFLOW_TOKEN or pass token)')
  }

  return getGhCliToken()
}

/**
 * Asynchronously resolves the GitHub token with optional release-bot and
 * GitHub App installation token exchange support.
 *
 * Precedence when `useReleaseBot` is true (default):
 *   1. explicit `token` argument
 *   2. `GITHUB_RELEASE_BOT_TOKEN` env var
 *   3. GitHub App installation token (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` + `GITHUB_APP_INSTALLATION_ID`)
 *   4. `GITHUB_WORKFLOW_TOKEN` env var
 *   5. `gh auth token` CLI fallback
 *
 * When `useReleaseBot` is false, steps 2 and 3 are skipped.
 */
export async function resolveGithubTokenAsync(
  tokenOrOptions?: string | ResolveGithubTokenOptions,
): Promise<string | undefined> {
  const options: ResolveGithubTokenOptions = typeof tokenOrOptions === 'string'
    ? { token: tokenOrOptions }
    : (tokenOrOptions ?? {})

  const {
    token,
    useReleaseBot = true,
    fetch: fetchFn = globalThis.fetch,
    allowCliFallback = true,
  } = options

  if (token) { return token }

  if (useReleaseBot) {
    const releaseBotToken = useEnv('GITHUB_RELEASE_BOT_TOKEN')?.trim()
    if (releaseBotToken) { return releaseBotToken }

    const appId = useEnv('GITHUB_APP_ID')?.trim()
    const privateKey = useEnv('GITHUB_APP_PRIVATE_KEY')
    const installationId = useEnv('GITHUB_APP_INSTALLATION_ID')?.trim()
    if (appId && privateKey && installationId) {
      return resolveGitHubAppToken(appId, privateKey, installationId, fetchFn)
    }
  }

  const workflowToken = useEnv('GITHUB_WORKFLOW_TOKEN')
  if (workflowToken) { return workflowToken }

  if (!allowCliFallback) {
    const envHint = useReleaseBot
      ? 'set GITHUB_RELEASE_BOT_TOKEN, GitHub App credentials, or GITHUB_WORKFLOW_TOKEN, or pass token'
      : 'set GITHUB_WORKFLOW_TOKEN or pass token'
    throw new Error(`GitHub token is missing (CLI fallback disabled; ${envHint})`)
  }

  return getGhCliToken()
}

/**
 * Builds standard GitHub API request headers with an asynchronously resolved token.
 */
export async function buildGithubHeaders(
  options: ResolveGithubTokenOptions & { json?: boolean } = {},
): Promise<Record<string, string>> {
  const { json = false, ...tokenOptions } = options
  const h: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  }
  if (json) { h['Content-Type'] = 'application/json' }
  const tok = await resolveGithubTokenAsync(tokenOptions)
  if (tok) { h.Authorization = `Bearer ${tok}` }
  return h
}
