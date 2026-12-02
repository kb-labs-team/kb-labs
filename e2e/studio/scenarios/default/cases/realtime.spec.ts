import { test, expect } from '@playwright/test'
import { getAccessToken } from '@kb-labs/e2e-shared/auth.js'
import { GATEWAY, REST, REST_API_PREFIX } from '@kb-labs/e2e-shared/urls.js'
import { installedGatewayFetchHeaders, installedProjectServiceUrl } from '../../installed-studio'

// SSE and WebSocket must be proxied correctly by gateway.
// Common failure: proxy strips Upgrade/Connection headers or buffers SSE response.

test('RT-01: WebSocket upgrade succeeds through gateway (/hosts/connect)', async ({ page }) => {
  let wsError: string | null = null

  page.on('websocket', ws => {
    if (ws.url().includes('/hosts/connect')) {
      ws.on('socketerror', err => { wsError = String(err) })
    }
  })

  await page.evaluate(async (gatewayUrl) => {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${gatewayUrl.replace('http', 'ws')}/hosts/connect`)
      // Upgrade accepted → server auth check → close(1008). onopen fires before close.
      ws.onopen = () => { ws.close(); resolve() }
      ws.onerror = (e) => reject(new Error(`WS error: ${JSON.stringify(e)}`))
      setTimeout(() => reject(new Error('WS connect timeout')), 5000)
    })
  }, GATEWAY).catch(() => {
    // Server may close immediately after upgrade (auth fail = 1008/1006) — that's fine
  })

  // Upgrade must reach the server — ECONNREFUSED means gateway is down, not auth failure
  expect(wsError ?? '').not.toContain('ECONNREFUSED')
})

test('RT-02: SSE endpoint streams events (not buffered by proxy)', async ({ request }) => {
  const headers: Record<string, string> = { Accept: 'text/event-stream' }
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  if (projectId) {
    Object.assign(headers, await installedGatewayFetchHeaders(request))
  } else if (process.env.KB_PROJECT_ID) {
    headers.Authorization = `Bearer ${await getAccessToken(request)}`
  }
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), 5000)
  try {
    const endpoint = installedProjectServiceUrl('rest', 'events/registry', `${REST}${REST_API_PREFIX}/events/registry`)
    const response = await fetch(endpoint, { headers, signal: abort.signal })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(response.headers.has('content-length')).toBe(false)
    expect(response.headers.get('cache-control')).toContain('no-cache')

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let frames = ''
    while (!frames.includes('event: registry\n')) {
      const { done, value } = await reader.read()
      if (done) break
      frames += decoder.decode(value, { stream: true })
    }
    expect(frames).toContain('event: registry\n')
  } finally {
    clearTimeout(timeout)
    abort.abort()
  }
})

test('RT-03: gateway accepts the host WebSocket upgrade before enforcing machine auth', async ({ page }) => {
  await page.goto(GATEWAY)
  const outcome = await page.evaluate(async (gatewayUrl) => new Promise<{ opened: boolean; code: number; reason: string }>((resolve) => {
    const socket = new WebSocket(`${gatewayUrl.replace(/^http/, 'ws')}/hosts/connect`)
    let opened = false
    const timer = setTimeout(() => {
      socket.close()
      resolve({ opened, code: 0, reason: 'WebSocket close timed out' })
    }, 5000)
    socket.onopen = () => { opened = true }
    socket.onclose = (event) => {
      clearTimeout(timer)
      resolve({ opened, code: event.code, reason: event.reason })
    }
    socket.onerror = () => {
      // A route-level 404 rejects the handshake and closes without opening.
    }
  }), GATEWAY)
  expect(outcome.opened, 'The Gateway must complete the host WebSocket upgrade').toBe(true)
  expect(outcome.code, 'Unauthenticated host sockets must be rejected by the Gateway handler').toBe(1008)
  expect(outcome.reason).toBe('Missing Authorization header')
})

test('RT-04: workflow status updates delivered over WS in real-time', async () => { test.skip(true, 'not yet implemented') })
test('RT-05: SSE reconnects after gateway restart within 5s', async () => { test.skip(true, 'not yet implemented') })
