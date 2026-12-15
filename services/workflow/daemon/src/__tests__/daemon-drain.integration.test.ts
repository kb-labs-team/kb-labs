import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { IEntityRegistry } from '@kb-labs/plugin-contracts'
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory'
import { mockLogger } from '@kb-labs/shared-testing'
import { EnvSecretProvider, WorkflowEngine } from '@kb-labs/workflow-engine'
import { createWorkflowWorker } from '../worker.js'
import { shutdownWorkflowComponents } from '../shutdown-components.js'
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js'

it('keeps daemon resources and liveness until an admitted dequeue actually drains after timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-daemon-drain-'))
  const cache = new InMemoryCache()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root, cache,
    storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger, secretProvider,
  })
  const run = await engine.createRun({
    spec: { name: 'daemon-drain', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  let entered!: () => void
  let release!: () => void
  let timedOut!: () => void
  const inZrem = new Promise<void>((resolve) => { entered = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const timeoutObserved = new Promise<void>((resolve) => { timedOut = resolve })
  const remove = cache.zrem.bind(cache)
  const zrem = vi.spyOn(cache, 'zrem').mockImplementation(async (key, member) => {
    if (key.endsWith('kb:jobqueue:normal')) { entered(); await proceed }
    return remove(key, member)
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 1,
  })
  const closeAdmission = vi.fn(async () => {})
  const disposeEngine = vi.fn(async () => engine.dispose())
  const closeServer = vi.fn(async () => {})
  const releaseLiveness = vi.fn(async () => {})
  vi.stubEnv('WORKFLOW_SHUTDOWN_TIMEOUT_MS', '25')
  const running = worker.start()
  try {
    await inZrem
    const shutdown = shutdownWorkflowComponents({
      closeAdmission,
      stopCron: async () => {},
      drainHttp: async () => {},
      stopWorker: async () => {
        try { await worker.stop() } catch (error) { timedOut(); throw error }
      },
      drainWorker: () => worker.waitForDrain(),
      disposeEngine,
      closeServer,
      releaseLiveness,
    }).then(() => undefined, (error: unknown) => error)
    await timeoutObserved
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closeAdmission).toHaveBeenCalledOnce()
    expect(disposeEngine).not.toHaveBeenCalled()
    expect(releaseLiveness).not.toHaveBeenCalled()
    release()
    expect(await shutdown).toEqual(expect.objectContaining({ message: expect.stringMatching(/timed out/i) }))
    expect((await engine.getRun(run.id))?.status).toBe('success')
    expect(backend.execute).toHaveBeenCalledTimes(1)
    expect(disposeEngine).toHaveBeenCalledOnce()
    expect(closeServer).toHaveBeenCalledOnce()
    expect(releaseLiveness).toHaveBeenCalledOnce()
  } finally {
    release()
    await worker.stop().catch(() => {})
    await running
    zrem.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
