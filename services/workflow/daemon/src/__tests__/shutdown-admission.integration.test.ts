import { expect, it, vi } from 'vitest'
import { request } from 'node:http'
import type { WorkflowEngine } from '@kb-labs/workflow-engine'
import { mockLogger } from '@kb-labs/shared-testing'
import { createServer } from '../server.js'
import { WorkflowAdmission } from "../workflow-admission.js"
import type { JobBroker } from '../job-broker.js'

it('rejects new HTTP requests once workflow shutdown begins', async () => {
  let stopping = false
  const options = {
    engine: { getMetrics: async () => ({ runs: {}, jobs: {} }) } as unknown as WorkflowEngine,
    jobBroker: {} as unknown as JobBroker,
    logger: mockLogger(),
    isStopping: () => stopping,
  }
  const server = await createServer(options)
  try {
    expect((await server.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200)
    stopping = true
    const response = await server.inject({ method: 'POST', url: '/api/v1/jobs' })
    expect(response.statusCode).toBe(503)
    expect((await server.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503)
  } finally {
    await server.close()
  }
}, 10000)

it('drains an admitted HTTP mutation even if its client disconnects', async () => {
  let entered!: () => void
  let release!: () => void
  const inside = new Promise<void>((resolve) => { entered = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const submit = async () => { entered(); await gate; return { id: 'run' } }
  const admission = new WorkflowAdmission()
  const server = await createServer({
    engine: {} as unknown as WorkflowEngine,
    jobBroker: { submit } as unknown as JobBroker,
    logger: mockLogger(), admission,
  })
  const address = await server.listen({ host: '127.0.0.1', port: 0 })
  const client = request(new URL('/api/v1/jobs', address), {
    method: 'POST', headers: { 'content-type': 'application/json' },
  })
  client.on('error', () => {})
  client.end(JSON.stringify({ type: 'fixture' }))
  try {
    await inside
    client.destroy()
    admission.close()
    let drained = false
    const draining = admission.drain().then(() => { drained = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(drained).toBe(false)
    expect((await server.inject({ method: 'POST', url: '/api/v1/jobs', payload: { type: 'fixture' } })).statusCode).toBe(503)
    release()
    await draining
  } finally {
    release()
    client.destroy()
    await server.close()
  }
}, 10000)

it('rejects a mutation that passed onRequest but has not entered its handler at shutdown', async () => {
  let entered!: () => void
  let release!: () => void
  const inside = new Promise<void>((resolve) => { entered = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const submit = vi.fn(async () => ({ id: 'run' }))
  const admission = new WorkflowAdmission()
  const server = await createServer({
    engine: {} as unknown as WorkflowEngine,
    jobBroker: { submit } as unknown as JobBroker,
    logger: mockLogger(), admission,
  })
  server.addHook('preHandler', async () => { entered(); await gate })
  const response = server.inject({ method: 'POST', url: '/api/v1/jobs', payload: { type: 'fixture' } })
  try {
    await inside
    admission.close()
    release()
    expect((await response).statusCode).toBe(503)
    await admission.drain()
    expect(submit).not.toHaveBeenCalled()
  } finally {
    release()
    await server.close()
  }
}, 10000)
