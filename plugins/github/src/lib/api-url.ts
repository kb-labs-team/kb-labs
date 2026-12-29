import { useEnv } from '@kb-labs/sdk'

export const GITHUB_API_DEFAULT_URL = 'https://api.github.com'

export function githubApiOrigin(): string {
  const rawBase = useEnv('GITHUB_API_URL')?.trim()
  return (rawBase && rawBase.length > 0 ? rawBase : GITHUB_API_DEFAULT_URL).replace(/\/+$/, '')
}

export function githubApiUrl(path: string): string {
  const base = githubApiOrigin()
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${base}${normalizedPath}`
}
