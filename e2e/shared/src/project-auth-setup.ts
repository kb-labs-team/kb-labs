import { request } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginAdmin } from './auth.js'

export const projectAuthStatePath = join(tmpdir(), 'kb-e2e-project-auth-state.json')

/**
 * Return `X-CSRF-Token` matching the seeded `kb_csrf` cookie in
 * `projectAuthStatePath` so Playwright `request.*` mutations pass Gateway CSRF.
 */
export function projectAuthExtraHeaders(): Record<string, string> | undefined {
  const fromEnv = process.env.KB_E2E_CSRF_TOKEN?.trim()
  if (fromEnv) {
    return { 'X-CSRF-Token': fromEnv }
  }
  if (!existsSync(projectAuthStatePath)) {
    return undefined
  }
  try {
    const parsed = JSON.parse(readFileSync(projectAuthStatePath, 'utf8')) as {
      cookies?: Array<{ name?: string; value?: string }>
    }
    const csrf = parsed.cookies?.find((c) => c.name === 'kb_csrf')?.value
    return csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : undefined
  } catch {
    return undefined
  }
}

/** Seed the Playwright request fixture with the secured host's admin session. */
export default async function projectAuthSetup(): Promise<void> {
  if (!process.env.KB_PROJECT_ID) return
  if (process.env.KB_E2E_PROJECT_AUTH_SEEDED === '1' && existsSync(projectAuthStatePath)) {
    return
  }

  const context = await request.newContext()
  try {
    await loginAdmin(context)
    await context.storageState({ path: projectAuthStatePath })
  } finally {
    await context.dispose()
  }
}
