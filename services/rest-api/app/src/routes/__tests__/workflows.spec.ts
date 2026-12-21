import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts'
import type { RestApiConfig } from '@kb-labs/rest-api-core'
import { registerWorkflowRoutes } from '../workflows'

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: {
    origins: [],
    allowCredentials: true,
    profile: 'dev',
  },
  plugins: [],
  mockMode: false,
}

type EventHandler = (event: unknown) => Promise<void>
let capturedHandlers: EventHandler[] = []

const { mockLogger, mockUnsubscribe, mockSubscribe, mockCache } = vi.hoisted(() => {
  const mockUnsubscribe = vi.fn()
  const mockCache = {
    zrangebyscore: vi.fn(async () => [] as string[]),
  }
  const mockLogger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => mockLogger,
  }
  const mockSubscribe = vi.fn((_channel: string, handler: EventHandler) => {
    capturedHandlers.push(handler)
    // Immediately emit a terminal event to close the SSE stream,
    // so app.inject() resolves instead of hanging.
    setTimeout(() => {
      handler({ type: 'run.finished', runId: 'run-123', payload: { status: 'success' } })
    }, 10)
    return mockUnsubscribe
  })
  return { mockLogger, mockUnsubscribe, mockSubscribe, mockCache }
})

vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    logger: mockLogger,
    cache: mockCache,
    eventBus: {
      subscribe: mockSubscribe,
    },
  },
}))

vi.mock('@kb-labs/workflow-constants', () => ({
  WORKFLOW_REDIS_CHANNEL: 'kb:wf:events',
}))

describe('registerWorkflowRoutes', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    vi.clearAllMocks()
    capturedHandlers = []
    app = Fastify({ logger: false })
    await registerWorkflowRoutes(app, BASE_CONFIG)
  })

  afterEach(async () => {
    await app.close()
  })

  describe('GET /workflows/runs/:runId/events (SSE)', () => {
    it('returns SSE headers and connected comment', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
      })

      expect(response.headers['content-type']).toBe('text/event-stream')
      expect(response.headers['cache-control']).toBe('no-cache, no-transform')
      expect(response.headers['connection']).toBe('keep-alive')
      expect(response.body).toContain(': connected')
    })

    it('emits workflow.event for matching runId', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
      })

      expect(response.body).toContain('event: workflow.event')
      expect(response.body).toContain('"type":"run.finished"')
      expect(response.body).toContain('"runId":"run-123"')
    })

    it('sets CORS headers for localhost:3000', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
        headers: { origin: 'http://localhost:3000' },
      })

      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000')
      expect(response.headers['access-control-allow-credentials']).toBe('true')
    })

    it('sets CORS headers for localhost:5173', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
        headers: { origin: 'http://localhost:5173' },
      })

      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    })

    it('does not set CORS headers for other origins', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
        headers: { origin: 'http://evil.com' },
      })

      expect(response.headers['access-control-allow-origin']).toBeUndefined()
    })

    it('calls unsubscribe on terminal event', async () => {
      await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
      })

      expect(mockUnsubscribe).toHaveBeenCalled()
    })

    it('filters events by runId — ignores other runs', async () => {
      // Override the mock to emit an event for a different runId first
      mockSubscribe.mockImplementationOnce((_channel, handler: EventHandler) => {
        setTimeout(async () => {
          // Event for a different run — should be ignored
          await handler({ type: 'step.started', runId: 'other-run', payload: {} })
          // Terminal event for our run — closes the stream
          await handler({ type: 'run.finished', runId: 'run-123', payload: {} })
        }, 10)
        return mockUnsubscribe
      })

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
      })

      // Should NOT contain the other-run event
      expect(response.body).not.toContain('other-run')
      expect(response.body).toContain('"runId":"run-123"')
    })
  })

  describe('GET /workflows/runs/:runId/logs (SSE)', () => {
    it('returns SSE headers and connected comment', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs?follow=1',
      })

      expect(response.headers['content-type']).toBe('text/event-stream')
      expect(response.headers['cache-control']).toBe('no-cache, no-transform')
      expect(response.headers['connection']).toBe('keep-alive')
      expect(response.body).toContain(': connected')
    })

    it('emits workflow.log events', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs',
      })

      expect(response.body).toContain('event: workflow.log')
      expect(response.body).toContain('"type":"run.finished"')
      expect(response.body).toContain('"runId":"run-123"')
    })

    it('sets CORS headers for localhost:3000', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs',
        headers: { origin: 'http://localhost:3000' },
      })

      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000')
      expect(response.headers['access-control-allow-credentials']).toBe('true')
    })

    it('does not set CORS headers for unknown origins', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs',
        headers: { origin: 'http://attacker.com' },
      })

      expect(response.headers['access-control-allow-origin']).toBeUndefined()
    })

    it('respects custom idleTimeoutMs query param', async () => {
      // Just verify the route accepts the param without error
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs?idleTimeoutMs=5000',
      })

      expect(response.headers['content-type']).toBe('text/event-stream')
    })
  })

  describe('cross-tenant SSE replay and live filtering', () => {
    const previousSecret = process.env.GATEWAY_INTERNAL_SECRET
    const secret = 'sse-tenant-secret'

    beforeEach(() => {
      process.env.GATEWAY_INTERNAL_SECRET = secret
      mockCache.zrangebyscore.mockResolvedValue([])
    })

    afterEach(() => {
      if (previousSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET }
      else { process.env.GATEWAY_INTERNAL_SECRET = previousSecret }
    })

    const authHeaders = (tenantId: string) =>
      forwardedIdentityHeaders(
        {
          type: 'user',
          source: 'browser-session',
          userId: `u-${tenantId}`,
          namespaceId: tenantId,
          tier: 'pro',
          permissions: ['workflow:read'],
        },
        secret,
      )

    it('filters both replayHistory and live events by tenantId on /events', async () => {
      mockCache.zrangebyscore.mockResolvedValueOnce([
        JSON.stringify({ data: { type: 'step.started', runId: 'run-123', tenantId: 'tenant-b', payload: { secret: 'other-replay' }, timestamp: '2026-01-01T00:00:01.000Z' } }),
        JSON.stringify({ data: { type: 'step.started', runId: 'run-123', tenantId: 'tenant-a', payload: { ok: 'mine-replay' }, timestamp: '2026-01-01T00:00:02.000Z' } }),
      ])
      mockSubscribe.mockImplementationOnce((_channel, handler: EventHandler) => {
        setTimeout(async () => {
          await handler({ type: 'step.succeeded', runId: 'run-123', tenantId: 'tenant-b', payload: { secret: 'other-live' }, timestamp: '2026-01-01T00:00:03.000Z' })
          await handler({ type: 'run.finished', runId: 'run-123', tenantId: 'tenant-a', payload: { ok: 'mine-live' }, timestamp: '2026-01-01T00:00:04.000Z' })
        }, 10)
        return mockUnsubscribe
      })

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/events',
        headers: authHeaders('tenant-a'),
      })

      expect(response.statusCode).toBe(200)
      expect(response.body).not.toContain('other-replay')
      expect(response.body).not.toContain('other-live')
      expect(response.body).toContain('mine-replay')
      expect(response.body).toContain('mine-live')
    })

    it('filters both replay and live events by tenantId on /logs', async () => {
      mockCache.zrangebyscore.mockResolvedValueOnce([
        JSON.stringify({ data: { type: 'log.appended', runId: 'run-123', payload: { tenantId: 'tenant-b', message: 'other-log-replay' }, timestamp: '2026-01-01T00:00:01.000Z' } }),
        JSON.stringify({ data: { type: 'log.appended', runId: 'run-123', payload: { activityTenantId: 'tenant-a', message: 'mine-log-replay' }, timestamp: '2026-01-01T00:00:02.000Z' } }),
      ])
      mockSubscribe.mockImplementationOnce((_channel, handler: EventHandler) => {
        setTimeout(async () => {
          await handler({ type: 'log.appended', runId: 'run-123', tenantId: 'tenant-b', payload: { message: 'other-log-live' }, timestamp: '2026-01-01T00:00:03.000Z' })
          await handler({ type: 'run.finished', runId: 'run-123', tenantId: 'tenant-a', payload: { message: 'mine-log-live' }, timestamp: '2026-01-01T00:00:04.000Z' })
        }, 10)
        return mockUnsubscribe
      })

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/workflows/runs/run-123/logs',
        headers: authHeaders('tenant-a'),
      })

      expect(response.statusCode).toBe(200)
      expect(response.body).not.toContain('other-log-replay')
      expect(response.body).not.toContain('other-log-live')
      expect(response.body).toContain('mine-log-replay')
      expect(response.body).toContain('mine-log-live')
    })
  })
})
