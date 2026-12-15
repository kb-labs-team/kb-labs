import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { IEntityRegistry } from '@kb-labs/plugin-contracts'
import { createProjectRegistry } from '@kb-labs/core-project-registry'
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory'
import { mockLogger } from '@kb-labs/shared-testing'
import { EnvSecretProvider, WorkflowEngine } from '@kb-labs/workflow-engine'
import { createWorkflowWorker } from '../worker.js'
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js'

// case: S-198.11
it('does not execute a removed registration’s queued job after the same project is added again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-registration-'))
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  await Promise.all([mkdir(projectA), mkdir(projectB)])
  const registry = createProjectRegistry({ root: join(root, 'home') })
  const cache = new InMemoryCache()
  const storage = new InMemoryStorage()
  const events = new InMemoryEventBus()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  let stopWorker: (() => Promise<void>) | undefined
  let workerRun: Promise<void> | undefined
  const spec = {
    name: 'registration-fixture', version: '1.0.0', on: { manual: true as const },
    jobs: { main: { runsOn: 'local' as const, steps: [
      { name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } },
    ] } },
  }
  const engineFor = (projectId: string, workspaceRoot: string) => new WorkflowEngine({
    projectId, workspaceRoot, cache, storage, events, logger, secretProvider,
  })
  try {
    const { project: first } = await registry.add(projectA)
    const { project: other } = await registry.add(projectB)
    const original = engineFor(first.id, projectA)
    const otherEngine = engineFor(other.id, projectB)
    const oldRun = await original.createRun({ spec, trigger: { type: 'manual' } })
    const otherRun = await otherEngine.createRun({ spec, trigger: { type: 'manual' } })
    await registry.remove(first.id)
    const { project: replacement } = await registry.add(projectA)
    expect(replacement.id).toBe(first.id)

    const current = engineFor(replacement.id, projectA)
    const newRun = await current.createRun({ spec, trigger: { type: 'manual' } })
    const worker = await createWorkflowWorker({
      engine: current, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
      platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot: projectA, projectRoot: projectA, projectId: replacement.id, concurrency: 1,
    })
    stopWorker = () => worker.stop()
    workerRun = worker.start()
    await vi.waitFor(async () => {
      expect((await current.getRun(newRun.id))?.status).toBe('success')
    }, { timeout: 10000 })

    expect(backend.execute).toHaveBeenCalledTimes(1)
    expect(await current.getRun(oldRun.id)).toMatchObject({ status: 'queued', inputs: oldRun.inputs })
    expect(await otherEngine.getRun(otherRun.id)).toMatchObject({ status: 'queued' })
  } finally {
    await stopWorker?.()
    await workerRun
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it('retains a scheduled retry across an engine restart without relying on a process timer', async () => {
  const cache = new InMemoryCache()
  const storage = new InMemoryStorage()
  const events = new InMemoryEventBus()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const createEngine = () => new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-retry-fixture',
    cache, storage, events, logger, secretProvider,
  })
  const original = createEngine()
  const run = await original.createRun({
    spec: { name: 'retry-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } },
    trigger: { type: 'manual' },
  })
  const job = run.jobs[0]!
  expect(await original.nextJob()).toMatchObject({ runId: run.id, jobId: job.id })
  await original.markJobStarted(run.id, job.id)
  vi.useFakeTimers()
  try {
    await original.markJobFailed(run.id, job.id, new Error('fixture network failure'), {
      code: 'FIXTURE_NETWORK', message: 'fixture network failure', kind: 'network',
      source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1000 })
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    // A daemon crash discards timers. A new engine must discover the durable retry intent.
    vi.clearAllTimers()
    await original.dispose()
    const restarted = createEngine()
    await vi.advanceTimersByTimeAsync(2000)
    expect(await restarted.nextJob()).toMatchObject({ runId: run.id, jobId: job.id })
    expect(await restarted.getRun(run.id)).toMatchObject({ jobs: [{ id: job.id, status: 'queued' }] })
  } finally {
    vi.useRealTimers()
    await original.dispose()
  }
}, 20000)

it('does not requeue a failed job after its run was cancelled during retry backoff', async () => {
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-retry-cancel-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), events: new InMemoryEventBus(),
    logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
  const run = await engine.createRun({
    spec: { name: 'retry-cancel-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } },
    trigger: { type: 'manual' },
  })
  const job = run.jobs[0]!
  expect(await engine.nextJob()).toMatchObject({ runId: run.id, jobId: job.id })
  await engine.markJobStarted(run.id, job.id)
  vi.useFakeTimers()
  try {
    await engine.markJobFailed(run.id, job.id, new Error('fixture network failure'), {
      code: 'FIXTURE_NETWORK', message: 'fixture network failure', kind: 'network',
      source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1000 })
    await engine.cancelRun(run.id)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await engine.nextJob()).toBeNull()
    expect((await engine.getRun(run.id))?.status).toBe('cancelled')
  } finally {
    vi.useRealTimers()
    await engine.dispose()
  }
}, 20000)

it('does not start a job when shutdown races a pending real dequeue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-stop-dequeue-'))
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const cache = new InMemoryCache()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root,
    cache, storage: new InMemoryStorage(),
    events: new InMemoryEventBus(), logger, secretProvider,
  })
  const run = await engine.createRun({
    spec: { name: 'shutdown-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } },
    trigger: { type: 'manual' },
  })
  let entered!: () => void
  let release!: () => void
  const enteredDequeue = new Promise<void>((resolve) => { entered = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const readRange = cache.zrangebyscore.bind(cache)
  let queueReads = 0
  const range = vi.spyOn(cache, 'zrangebyscore').mockImplementation(async (key, min, max) => {
    const result = await readRange(key, min, max)
    if (key.endsWith('kb:jobqueue:normal') && ++queueReads === 2) {
      entered()
      await proceed
    }
    return result
  })
  const remove = vi.spyOn(cache, 'zrem')
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 1,
  })
  const running = worker.start()
  try {
    await enteredDequeue
    const stopping = worker.stop()
    release()
    await stopping
    await running
    expect(backend.execute).not.toHaveBeenCalled()
    expect(remove.mock.calls.filter(([key]) => key.includes('kb:jobqueue:'))).toHaveLength(0)
    expect(await engine.getRun(run.id)).toMatchObject({ status: 'queued' })
    await expect(engine.nextJob()).resolves.toMatchObject({ runId: run.id })
  } finally {
    release()
    await worker.stop()
    await running
    range.mockRestore()
    remove.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it('waits for a dequeue already sent to zrem and leaves the next job queued', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-stop-zrem-'))
  const cache = new InMemoryCache()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  let enteredBackend!: () => void
  let releaseBackend!: () => void
  const inBackend = new Promise<void>((resolve) => { enteredBackend = resolve })
  const backendProceed = new Promise<void>((resolve) => { releaseBackend = resolve })
  backend.execute.mockImplementation(async () => {
    enteredBackend()
    await backendProceed
    return { ok: true, data: { status: 'success', outputs: {} }, executionTimeMs: 0 }
  })
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root, cache,
    storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger, secretProvider,
  })
  const spec = { name: 'stop-zrem-fixture', version: '1.0.0', on: { manual: true }, jobs: {
    main: { runsOn: 'local' as const, steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }] },
  } }
  const first = await engine.createRun({ spec, trigger: { type: 'manual' } })
  // Give the second entry a later queue score, independent of random IDs.
  await new Promise<void>((resolve) => setTimeout(resolve, 5))
  const second = await engine.createRun({ spec, trigger: { type: 'manual' } })
  let entered!: () => void
  let release!: () => void
  const inZrem = new Promise<void>((resolve) => { entered = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const remove = cache.zrem.bind(cache)
  let intercept = true
  const zrem = vi.spyOn(cache, 'zrem').mockImplementation(async (key, member) => {
    if (intercept && key.endsWith('kb:jobqueue:normal')) {
      intercept = false
      entered()
      await proceed
    }
    return remove(key, member)
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 1,
  })
  const running = worker.start()
  try {
    await inZrem
    // Calling start on an already running worker remains a no-op.
    await worker.start()
    let stopped = false
    const stopping = worker.stop().then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    release()
    await inBackend
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stopped).toBe(false)
    releaseBackend()
    await stopping
    expect(backend.execute).toHaveBeenCalledTimes(1)
    expect((await engine.getRun(first.id))?.status).toBe('success')
    expect((await engine.getRun(second.id))?.status).toBe('queued')
    await expect(engine.nextJob()).resolves.toMatchObject({ runId: second.id })
    await running
  } finally {
    release()
    releaseBackend()
    await worker.stop()
    await running
    zrem.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it('continues waiting on a timed-out dequeue when stop is called again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-stop-timeout-'))
  const cache = new InMemoryCache()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root, cache,
    storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger, secretProvider,
  })
  const run = await engine.createRun({
    spec: { name: 'timeout-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  let entered!: () => void
  let release!: () => void
  const inZrem = new Promise<void>((resolve) => { entered = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const remove = cache.zrem.bind(cache)
  const zrem = vi.spyOn(cache, 'zrem').mockImplementation(async (key, member) => {
    if (key.endsWith('kb:jobqueue:normal')) {
      entered()
      await proceed
    }
    return remove(key, member)
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 1,
  })
  vi.stubEnv('WORKFLOW_SHUTDOWN_TIMEOUT_MS', '25')
  const running = worker.start()
  try {
    await inZrem
    await expect(worker.stop()).rejects.toThrow(/timed out/i)
    vi.stubEnv('WORKFLOW_SHUTDOWN_TIMEOUT_MS', '5000')
    let settled = false
    const stopping = worker.stop().finally(() => { settled = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    release()
    await stopping
    expect((await engine.getRun(run.id))?.status).toBe('success')
    expect(backend.execute).toHaveBeenCalledTimes(1)
  } finally {
    release()
    await running
    zrem.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it('drains all worker loops before reporting a concurrent admission failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-stop-concurrent-'))
  const cache = new InMemoryCache()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root, cache,
    storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger, secretProvider,
  })
  const run = await engine.createRun({
    spec: { name: 'concurrent-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  let rejectEntered!: () => void
  let rejectRelease!: () => void
  let removeEntered!: () => void
  let removeRelease!: () => void
  const rejecting = new Promise<void>((resolve) => { rejectEntered = resolve })
  const rejectGate = new Promise<void>((resolve) => { rejectRelease = resolve })
  const removing = new Promise<void>((resolve) => { removeEntered = resolve })
  const removeGate = new Promise<void>((resolve) => { removeRelease = resolve })
  const dequeue = engine.nextJob.bind(engine)
  let calls = 0
  const nextJob = vi.spyOn(engine, 'nextJob').mockImplementation(async (signal) => {
    if (++calls === 1) {
      rejectEntered()
      await rejectGate
      throw new Error('fixture admission failure')
    }
    return dequeue(signal)
  })
  const remove = cache.zrem.bind(cache)
  const zrem = vi.spyOn(cache, 'zrem').mockImplementation(async (key, member) => {
    if (key.endsWith('kb:jobqueue:normal')) {
      removeEntered()
      await removeGate
    }
    return remove(key, member)
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 2,
  })
  const running = worker.start()
  try {
    await Promise.all([rejecting, removing])
    let settled = false
    const stopping = worker.stop().then(
      () => undefined,
      (error: unknown) => error,
    ).finally(() => { settled = true })
    rejectRelease()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    removeRelease()
    expect(await stopping).toEqual(expect.objectContaining({ message: 'fixture admission failure' }))
    expect((await engine.getRun(run.id))?.status).toBe('success')
    expect(backend.execute).toHaveBeenCalledTimes(1)
  } finally {
    rejectRelease()
    removeRelease()
    await worker.stop().catch(() => {})
    await running
    nextJob.mockRestore()
    zrem.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

it.each(['secrets', 'mark-started'] as const)('releases the local claim after %s setup rejects', async (failure) => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-claim-cleanup-'))
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: root, cache: new InMemoryCache(),
    storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger, secretProvider,
  })
  const run = await engine.createRun({
    spec: { name: 'claim-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  const entry = await engine.nextJob()
  expect(entry).not.toBeNull()
  let failed!: () => void
  const failureObserved = new Promise<void>((resolve) => { failed = resolve })
  const fail = async () => { failed(); throw new Error('fixture setup failure') }
  const secrets = vi.spyOn(secretProvider, 'resolve')
  const started = vi.spyOn(engine, 'markJobStarted')
  if (failure === 'secrets') { secrets.mockImplementationOnce(fail) }
  else { started.mockImplementationOnce(fail) }
  let calls = 0
  const nextJob = vi.spyOn(engine, 'nextJob').mockImplementation(async () => {
    const call = ++calls
    if (call === 1) { return entry }
    if (call === 2) {
      await failureObserved
      await new Promise<void>((resolve) => setImmediate(resolve))
      return entry
    }
    return null
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: root, projectRoot: root, projectId: 'prj_0000000000000001', concurrency: 2,
  })
  const running = worker.start()
  try {
    await vi.waitFor(async () => {
      expect((await engine.getRun(run.id))?.status).toBe('success')
    }, { timeout: 8000 })
    expect(backend.execute).toHaveBeenCalledTimes(1)
  } finally {
    await worker.stop().catch(() => {})
    await running
    nextJob.mockRestore()
    started.mockRestore()
    secrets.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
