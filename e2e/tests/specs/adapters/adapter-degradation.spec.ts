import { test, expect, type APIRequestContext } from '@playwright/test'
import { GATEWAY, REST } from '../../fixtures/urls.js'
import { decodeUxSuccessResult } from '@kb-labs/core-platform/ux-result'

interface AdapterStatus {
  slot: string
  mode: string
  implementation: string
  reason?: string
  recordedAt: string
}

async function readAdapterStatuses(request: APIRequestContext): Promise<AdapterStatus[]> {
  const response = await request.get(`${GATEWAY}/health/adapters`)
  return decodeUxSuccessResult<AdapterStatus[]>(await response.json())
}

// Verifies graceful adapter degradation: slots not configured in kb.config.json
// fall back to InMemory (working) or NoOp (throw AdapterUnavailableError).
// Shape: AdapterSlotStatus[] — [{ slot, mode, implementation, reason?, recordedAt }]

test('AD-01: GET /health/adapters returns 200 with an array', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).toBe(200)
  const statuses = await readAdapterStatuses(request)
  expect(Array.isArray(statuses)).toBe(true)
})

test('AD-02: each adapter status entry has required fields', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).toBe(200)
  const statuses = await readAdapterStatuses(request)
  expect(statuses.length).toBeGreaterThan(0)
  for (const entry of statuses) {
    expect(typeof entry.slot).toBe('string')
    expect(['real', 'inmemory', 'noop']).toContain(entry.mode)
    expect(typeof entry.implementation).toBe('string')
    expect(typeof entry.recordedAt).toBe('string')
  }
})

test('AD-03: llm slot is noop when not configured', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).toBe(200)
  const statuses = await readAdapterStatuses(request)
  const llm = statuses.find(s => s.slot === 'llm')

  // Skip must come before assertions — otherwise an absent llm entry causes a
  // TypeError crash rather than a clean skip signal.
  test.skip(!llm, 'llm slot not present in status registry')

  // llm has no honest fallback — must be noop when not configured
  expect(llm!.mode).toBe('noop')
  expect(llm!.reason).toBe('not-configured')
})

test('AD-04: cache slot is inmemory or real (never noop)', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).toBe(200)
  const statuses = await readAdapterStatuses(request)
  const cache = statuses.find(s => s.slot === 'cache')
  if (!cache) return
  // cache always has a working fallback — InMemoryCache or a real adapter
  expect(['inmemory', 'real']).toContain(cache.mode)
})

test('AD-05: /health/adapters is public — no auth required', async ({ request }) => {
  // Must return 200 without Authorization header
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).not.toBe(401)
  expect(res.status()).not.toBe(403)
  expect(res.status()).toBe(200)
})

test('AD-06: all slots in the registry have a known mode', async ({ request }) => {
  const res = await request.get(`${GATEWAY}/health/adapters`)
  expect(res.status()).toBe(200)
  const statuses = await readAdapterStatuses(request)
  const validModes = new Set(['real', 'inmemory', 'noop'])
  for (const s of statuses) {
    expect(validModes.has(s.mode),
      `slot "${s.slot}" has unexpected mode "${s.mode}"`).toBe(true)
  }
})

test('AD-07: LLM noop slot returns ADAPTER_UNAVAILABLE when called via REST API', async ({ request }) => {
  // Attempt to trigger an LLM-backed operation without a real LLM configured.
  // The platform must return a structured error, not a 500 crash.
  const res = await request.post(`${REST}/api/v1/llm/complete`, {
    data: { prompt: 'hello' },
  })
  // 404 = endpoint doesn't exist yet (skip), structured unavailable error = expected
  test.skip(res.status() === 404, 'LLM complete endpoint not available in this environment')
  expect([422, 502, 503]).toContain(res.status())
  const body = await res.json() as { ok?: boolean; code?: string; error?: { code?: string } }
  expect(body.ok).toBe(false)
  expect(['ADAPTER_UNAVAILABLE', 'KB_HOST_ADAPTER_UNAVAILABLE']).toContain(body.code ?? body.error?.code)
})
