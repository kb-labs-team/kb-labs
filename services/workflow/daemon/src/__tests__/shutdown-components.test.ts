import { expect, it, vi } from 'vitest'
import { shutdownWorkflowComponents } from '../shutdown-components.js'

it('closes remaining resources and preserves the worker shutdown failure', async () => {
  const failure = new Error('worker shutdown timed out')
  const stopCron = vi.fn(async () => {})
  const stopWorker = vi.fn(async () => { throw failure })
  const disposeEngine = vi.fn(async () => {})
  const closeServer = vi.fn(async () => {})
  await expect(shutdownWorkflowComponents({
    closeAdmission: async () => {}, stopCron, stopWorker,
    drainHttp: async () => {}, drainWorker: async () => {}, disposeEngine, closeServer, releaseLiveness: async () => {},
  })).rejects.toBe(failure)
  expect(stopCron).toHaveBeenCalledOnce()
  expect(disposeEngine).toHaveBeenCalledOnce()
  expect(closeServer).toHaveBeenCalledOnce()
})

it('preserves multiple shutdown errors while attempting every close', async () => {
  const workerFailure = new Error('worker failure')
  const engineFailure = new Error('engine failure')
  const closeServer = vi.fn(async () => {})
  await expect(shutdownWorkflowComponents({
    closeAdmission: async () => {},
    stopCron: async () => {},
    stopWorker: async () => { throw workerFailure },
    drainHttp: async () => {},
    drainWorker: async () => {},
    disposeEngine: async () => { throw engineFailure },
    closeServer,
    releaseLiveness: async () => {},
  })).rejects.toMatchObject({ errors: [workerFailure, engineFailure] })
  expect(closeServer).toHaveBeenCalledOnce()
})
