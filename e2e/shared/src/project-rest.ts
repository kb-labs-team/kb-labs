import type { APIRequestContext, APIResponse } from '@playwright/test'
import { csrfHeadersFromContext, loginAdmin } from './auth.js'
import { GATEWAY } from './urls.js'

export interface ProjectRestMutationOptions {
  data?: unknown
  headers?: Record<string, string>
}

function assertProjectRelativePath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/api/v1/')) {
    throw new Error('project REST path must be service-relative, without /api/v1')
  }
}

/** Resolve the installed fixture through the host registry, then use its project REST route. */
export async function projectRest(
  request: APIRequestContext,
  projectPath = process.env['KB_E2E_PROJECT_PATH'] ?? '/workspace/kb-e2e',
) {
  if (process.env['KB_LOCAL_DEV_STAND'] !== '1') {
    await loginAdmin(request)
  }
  const response = await request.get(`${GATEWAY}/api/v1/projects`, { timeout: 30_000 })
  if (!response.ok()) throw new Error(`project list failed: ${response.status()}`)
  const body: unknown = await response.json()
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true || !('data' in body) || !Array.isArray(body.data)) {
    throw new Error('project list returned an invalid envelope')
  }
  const matches = body.data.filter((item: unknown) => item && typeof item === 'object' && 'path' in item && item.path === projectPath)
  if (matches.length !== 1 || typeof matches[0].id !== 'string' || !matches[0].id) {
    throw new Error(`expected exactly one registered project for ${projectPath}`)
  }
  const base = `${GATEWAY}/api/v1/projects/${encodeURIComponent(matches[0].id)}/rest`
  const buildUnsafeHeaders = async (extra?: Record<string, string>): Promise<Record<string, string>> => ({
    Origin: GATEWAY,
    ...(await csrfHeadersFromContext(request)),
    ...(extra ?? {}),
  })
  return {
    get(path: string): Promise<APIResponse> {
      assertProjectRelativePath(path)
      return request.get(`${base}${path}`, { timeout: 30_000 })
    },
    async post(path: string, options?: ProjectRestMutationOptions): Promise<APIResponse> {
      assertProjectRelativePath(path)
      return request.post(`${base}${path}`, {
        data: options?.data,
        headers: await buildUnsafeHeaders(options?.headers),
        timeout: 30_000,
      })
    },
    async put(path: string, options?: ProjectRestMutationOptions): Promise<APIResponse> {
      assertProjectRelativePath(path)
      return request.put(`${base}${path}`, {
        data: options?.data,
        headers: await buildUnsafeHeaders(options?.headers),
        timeout: 30_000,
      })
    },
    async delete(path: string, options?: ProjectRestMutationOptions): Promise<APIResponse> {
      assertProjectRelativePath(path)
      return request.delete(`${base}${path}`, {
        data: options?.data,
        headers: await buildUnsafeHeaders(options?.headers),
        timeout: 30_000,
      })
    },
  }
}
