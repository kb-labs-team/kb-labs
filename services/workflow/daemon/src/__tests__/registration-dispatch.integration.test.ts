import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { IEntityRegistry } from '@kb-labs/plugin-contracts'
import { createProjectRegistry, ProjectRegistryError, withFileLock, type ProjectRegistry } from '@kb-labs/core-project-registry'
import type { ProjectRegistryFile, ProjectStatus } from '@kb-labs/core-contracts'
import { PlatformContainer } from '@kb-labs/core-runtime'
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory'
import { mockLogger } from '@kb-labs/shared-testing'
import { EnvSecretProvider, WorkflowEngine, WorkflowService } from '@kb-labs/workflow-engine'
import { createWorkflowWorker } from '../worker.js'
import { WorkflowHostService } from '../host/workflow-host-service.js'
import { JobBroker } from '../job-broker.js'
import { CronScheduler } from '../cron-scheduler.js'
import { createProjectWorkflowAdmission } from '../project-workflow-admission.js'
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js'

// The v1 runtime reads disabled records, so exercise the transition with a fixture writer.
function setRegistryStatus(registry: ProjectRegistry, status: ProjectStatus): Promise<void> {
  return withFileLock(`${registry.filePath}.lock`, async () => {
    const snapshot = JSON.parse(await readFile(registry.filePath, 'utf8')) as ProjectRegistryFile
    snapshot.projects[0]!.status = status
    await writeFile(registry.filePath, JSON.stringify(snapshot))
  })
}

// case: S-198.11, S-198.20
it('does not execute a removed registration’s queued job after the same project is added again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-registration-'))
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  await Promise.all([mkdir(projectA), mkdir(projectB)])
  const registry = createProjectRegistry({
    root: join(root, 'home'),
    now: () => new Date('2026-12-01T12:00:00Z'),
  })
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
  const platform = new PlatformContainer()
  platform.setAdapter('storage', storage)
  platform.setAdapter('logger', logger)
  const cliApi = {} as unknown as IEntityRegistry
  const workflows = new WorkflowService({ cliApi, platform, workspaceRoot: projectA })
  const engineFor = async (projectId: string, workspaceRoot: string) => new WorkflowEngine({
    projectId, workspaceRoot, cache, storage, events, logger, secretProvider,
    projectAdmission: await createProjectWorkflowAdmission(registry, projectId, workspaceRoot),
  })
  try {
    const { project: first } = await registry.add(projectA)
    const stateDir = registry.stateDir(first.id)
    const { project: other } = await registry.add(projectB)
    const original = await engineFor(first.id, projectA)
    const otherEngine = await engineFor(other.id, projectB)
    const admitted = await original.createRun({ spec, trigger: { type: 'manual' } })
    const dequeued = await original.nextJob()
    expect(dequeued?.runId).toBe(admitted.id)
    const legacy = new WorkflowEngine({
      projectId: first.id, workspaceRoot: projectA, cache, storage, events, logger, secretProvider,
    })
    const workflow = await workflows.create(spec)
    const unowned = await legacy.createRun({
      spec, trigger: { type: 'manual' }, inputs: { source: 'old' }, metadata: { workflowId: workflow.id },
    })
    const concurrencyGroup = 'shared-build'
    const oldRun = await original.createRun({
      spec, trigger: { type: 'manual' }, inputs: { source: 'old' }, concurrencyGroup,
    })
    const otherRun = await otherEngine.createRun({ spec, trigger: { type: 'manual' } })
    await registry.remove(first.id)
    const { project: replacement } = await registry.add(projectA)
    expect(replacement.id).toBe(first.id)
    expect(registry.stateDir(replacement.id)).toBe(stateDir)
    expect(replacement.addedAt).toBe(first.addedAt)
    expect(replacement.registrationId).not.toBe(first.registrationId)
    await expect(original.markJobStarted(admitted.id, dequeued!.jobId)).resolves.toBe(false)
    await expect(original.createRun({ spec, trigger: { type: 'schedule' } })).rejects.toMatchObject({ code: 'KB_PROJECT_UNKNOWN' })

    const current = await engineFor(replacement.id, projectA)
    await current.cleanupStaleRuns()
    const currentRun = await current.createRun({ spec, trigger: { type: 'manual' }, concurrencyGroup })
    await expect(current.createRun({ spec, trigger: { type: 'manual' }, concurrencyGroup })).rejects.toThrow('already locked')
    await expect(current.nextJob()).resolves.toMatchObject({ runId: currentRun.id })
    await current.cancelRun(currentRun.id)
    const service = new WorkflowHostService({
      engine: current, jobBroker: new JobBroker(current, logger, platform), logger, workflowService: workflows,
    })
    const rerun = await service.rerunWorkflow(unowned.id, {})
    expect(rerun.runId).not.toBe(unowned.id)
    await expect(original.nextJob()).resolves.toBeNull()
    const markStarted = vi.spyOn(current, 'markJobStarted').mockRejectedValueOnce(new ProjectRegistryError({
      code: 'KB_PROJECT_REGISTRY_LOCKED', details: { timeoutMs: '50' },
    }, 'fixture admission lock contention'))
    const worker = await createWorkflowWorker({
      engine: current, secretProvider, cliApi, logger,
      platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot: projectA, projectRoot: projectA, projectId: replacement.id, concurrency: 1,
    })
    stopWorker = () => worker.stop()
    workerRun = worker.start()
    await vi.waitFor(async () => {
      expect(await current.getRun(rerun.runId)).toMatchObject({
        status: 'success', inputs: unowned.inputs, metadata: { workflowRegistrationId: replacement.registrationId },
      })
    }, { timeout: 10000 })

    expect(markStarted).toHaveBeenCalledTimes(2)
    expect(backend.execute).toHaveBeenCalledTimes(1)
    expect(await current.getRun(oldRun.id)).toMatchObject({ status: 'queued', inputs: oldRun.inputs })
    expect(await current.getRun(admitted.id)).toMatchObject({ status: 'queued' })
    expect(await current.getRun(unowned.id)).toMatchObject({ status: 'queued' })
    expect(await otherEngine.getRun(otherRun.id)).toMatchObject({ status: 'queued' })
  } finally {
    await stopWorker?.()
    await workerRun
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

// case: S-198.21
it('rejects a warm cron when its registered path now points to another project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-cron-project-'))
  const projectA = join(root, 'a')
  const projectB = join(root, 'b')
  const registry = createProjectRegistry({ root: join(root, 'home') })
  const cache = new InMemoryCache()
  const storage = new InMemoryStorage()
  const events = new InMemoryEventBus()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const cronFor = async (workspaceRoot: string) => {
    const { project } = await registry.add(workspaceRoot)
    const engine = new WorkflowEngine({
      projectId: project.id, workspaceRoot, cache, storage, events, logger, secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, project.id, workspaceRoot),
    })
    const cron = new CronScheduler({
      workflowEngine: engine, logger, jobBroker: new JobBroker(engine, logger, new PlatformContainer()),
    })
    cron.registerUserCron({ id: 'nightly', enabled: true, schedule: '0 2 * * *', handler: 'builtin:shell' })
    return { cron, engine }
  }
  try {
    await Promise.all([mkdir(projectA), mkdir(projectB)])
    const a = await cronFor(projectA)
    const b = await cronFor(projectB)
    await rename(projectA, join(root, 'a-original'))
    await symlink(projectB, projectA, 'dir')
    await a.cron.triggerNow('nightly')
    expect(logger.error).toHaveBeenCalledWith('Failed to execute cron job', expect.objectContaining({
      code: 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH',
    }), { cronJobId: 'nightly', errorCode: 'KB_PROJECT_RUNTIME_IDENTITY_MISMATCH' })
    expect(await a.engine.getStateStore().getAllRunIds()).toEqual([])
    expect(await b.engine.getStateStore().getAllRunIds()).toEqual([])
    await b.cron.triggerNow('nightly')
    expect(await b.engine.getStateStore().getAllRunIds()).toEqual([b.cron.getJob('nightly')?.lastRun?.id])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// case: S-198.12
it('keeps a job queued across disabled dequeue and disabled start, then runs it once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-disabled-cron-'))
  const registry = createProjectRegistry({ root: join(root, 'home') })
  const workspaceRoot = join(root, 'project')
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  let stopWorker: (() => Promise<void>) | undefined
  let workerRun: Promise<void> | undefined
  try {
    await mkdir(workspaceRoot)
    const { project } = await registry.add(workspaceRoot)
    const engine = new WorkflowEngine({
      projectId: project.id, workspaceRoot, cache: new InMemoryCache(), storage: new InMemoryStorage(),
      events: new InMemoryEventBus(), logger, secretProvider,
      projectAdmission: await createProjectWorkflowAdmission(registry, project.id, workspaceRoot),
    })
    const run = await engine.createRun({
      spec: { name: 'disabled-fixture', version: '1.0.0', on: { manual: true }, jobs: {
        main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
      } },
      trigger: { type: 'manual' },
    })
    await setRegistryStatus(registry, 'disabled')
    await expect(engine.nextJob()).rejects.toMatchObject({ code: 'KB_PROJECT_UNKNOWN' })
    expect(await engine.getRun(run.id)).toMatchObject({ status: 'queued' })
    await setRegistryStatus(registry, 'active')
    // Resolution runs after the worker dequeues and before it records the start.
    vi.spyOn(secretProvider, 'resolve').mockImplementationOnce(async () => {
      await setRegistryStatus(registry, 'disabled')
      return {}
    })
    const reschedule = vi.spyOn(engine, 'rescheduleJob')
    const worker = await createWorkflowWorker({
      engine, secretProvider, logger, cliApi: {} as unknown as IEntityRegistry,
      platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectId: project.id, concurrency: 1,
    })
    stopWorker = () => worker.stop()
    workerRun = worker.start()
    await vi.waitFor(() => expect(reschedule).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id }), 1000), {
      timeout: 10000,
    })
    await reschedule.mock.results[0]!.value
    expect(await engine.getRun(run.id)).toMatchObject({ status: 'queued' })
    expect(backend.execute).not.toHaveBeenCalled()
    await setRegistryStatus(registry, 'active')
    await vi.waitFor(async () => expect(await engine.getRun(run.id)).toMatchObject({ status: 'success' }), {
      timeout: 10000,
    })
    expect(backend.execute).toHaveBeenCalledTimes(1)
    expect(await engine.getStateStore().getAllRunIds()).toEqual([run.id])
    expect(await engine.nextJob()).toBeNull()
  } finally {
    await stopWorker?.()
    await workerRun
    await rm(root, { recursive: true, force: true })
  }
}, 25000)

// case: S-198.12
it('defers a retry while the current registration is disabled and enqueues it once after enable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-disabled-retry-'))
  const registry = createProjectRegistry({ root: join(root, 'home') })
  const workspaceRoot = join(root, 'project')
  const logger = mockLogger()
  let engine: WorkflowEngine | undefined
  try {
    await mkdir(workspaceRoot)
    const { project } = await registry.add(workspaceRoot)
    const current = new WorkflowEngine({
      projectId: project.id, workspaceRoot, cache: new InMemoryCache(), storage: new InMemoryStorage(),
      events: new InMemoryEventBus(), logger, secretProvider: new EnvSecretProvider(),
      projectAdmission: await createProjectWorkflowAdmission(registry, project.id, workspaceRoot),
    })
    engine = current
    const run = await current.createRun({
      spec: { name: 'disabled-retry-fixture', version: '1.0.0', on: { manual: true }, jobs: {
        main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
      } },
      trigger: { type: 'manual' },
    })
    const job = run.jobs[0]!
    await expect(current.nextJob()).resolves.toMatchObject({ runId: run.id, jobId: job.id })
    await expect(current.markJobStarted(run.id, job.id)).resolves.toBe(true)
    await setRegistryStatus(registry, 'disabled')
    const admit = vi.spyOn(registry, 'withActiveRegistration')
    await current.markJobFailed(run.id, job.id, new Error('fixture network failure'), {
      code: 'FIXTURE_NETWORK', message: 'fixture network failure', kind: 'network',
      source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 10 })
    await vi.waitFor(() => expect(admit).toHaveBeenCalled(), { timeout: 5000 })
    await expect(admit.mock.results[0]!.value).rejects.toMatchObject({ code: 'KB_PROJECT_UNKNOWN' })
    expect(await current.getRun(run.id)).toMatchObject({ jobs: [{ id: job.id, status: 'failed' }] })
    await expect(current.nextJob()).resolves.toBeNull()
    await setRegistryStatus(registry, 'active')
    await vi.waitFor(async () => {
      await expect(current.nextJob()).resolves.toMatchObject({ runId: run.id, jobId: job.id })
    }, { timeout: 5000 })
    expect(await current.getRun(run.id)).toMatchObject({ jobs: [{ id: job.id, status: 'queued' }] })
    await expect(current.nextJob()).resolves.toBeNull()
  } finally {
    await engine?.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

// case: S-188.5, S-188.6
it('recovers an unstarted durable retry with an empty cache and does not replay a recorded start', async () => {
  const storage = new InMemoryStorage()
  const documentDatabase = new InMemoryDocumentDatabase()
  const events = new InMemoryEventBus()
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const createEngine = () => new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-retry-fixture',
    cache: new InMemoryCache(), storage, documentDatabase, events, logger, secretProvider,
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
  const step = job.steps[0]!
  await original.markStepStarted(run.id, job.id, step.id)
  await original.markStepFailed(run.id, job.id, step.id, new Error('fixture network failure'))
  vi.useFakeTimers()
  try {
    await original.markJobFailed(run.id, job.id, new Error('fixture network failure'), {
      code: 'FIXTURE_NETWORK', message: 'fixture network failure', kind: 'network',
      source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1000 }, step.id)
    await original.dispose()
    const restarted = createEngine()
    const pending = (await restarted.getRun(run.id))?.jobs[0]?.retryIntent
    expect(pending).toMatchObject({ state: 'pending', attempt: 1 })
    const delay = pending!.dueAt - Date.now()
    expect(delay).toBeGreaterThanOrEqual(1000)
    await vi.advanceTimersByTimeAsync(delay - 1)
    await expect(restarted.nextJob()).resolves.toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    const selected = await restarted.nextJob()
    expect(selected).toMatchObject({ runId: run.id, jobId: job.id, retryAttempt: 1 })
    await restarted.dispose()

    const workerA = createEngine()
    const workerB = createEngine()
    await expect(workerA.nextJob()).resolves.toEqual(selected)
    await expect(workerB.nextJob()).resolves.toEqual(selected)
    const claims = await Promise.all([
      workerA.markJobStarted(run.id, job.id, selected!.retryAttempt),
      workerB.markJobStarted(run.id, job.id, selected!.retryAttempt),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const afterStart = createEngine()
    await expect(afterStart.nextJob()).resolves.toBeNull()
    expect(await afterStart.getRun(run.id)).toMatchObject({ jobs: [{
      id: job.id, status: 'running', steps: [{ id: step.id, status: 'queued' }],
    }] })
    await afterStart.cleanupStaleRuns()
    expect(await afterStart.getRun(run.id)).toMatchObject({ status: 'running' })
    await vi.advanceTimersByTimeAsync(30000)
    await afterStart.renewDaemonLease()
    await afterStart.reconcileAbandonedRuns()
    await vi.advanceTimersByTimeAsync(15001)
    await afterStart.renewDaemonLease()
    await afterStart.reconcileAbandonedRuns()
    await expect(afterStart.nextJob()).resolves.toBeNull()
    expect(await afterStart.getRun(run.id)).toMatchObject({ status: 'failed' })
  } finally {
    vi.useRealTimers()
    await original.dispose()
  }
}, 20000)

// case: S-188.15
it('renews ownership independently of a failed recovery and an unavailable cache', async () => {
  vi.useFakeTimers()
  const cache = new InMemoryCache()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-heartbeat-fixture',
    cache, storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
  const cacheWrite = vi.spyOn(cache, 'set').mockRejectedValue(new Error('cache unavailable'))
  const recovery = vi.spyOn(engine, 'reconcileAbandonedRuns').mockRejectedValueOnce(new Error('recovery unavailable'))
  try {
    await engine.renewDaemonLease()
    await expect(engine.reconcileAbandonedRuns()).rejects.toThrow('recovery unavailable')
    await vi.advanceTimersByTimeAsync(30000)
    await engine.renewDaemonLease()
    await engine.reconcileAbandonedRuns()
    expect(cacheWrite).not.toHaveBeenCalled()
    expect(recovery).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(45001)
    await expect(engine.renewDaemonLease()).rejects.toMatchObject({ name: 'WorkflowRuntimeLeaseLostError' })
  } finally {
    await engine.dispose()
    vi.useRealTimers()
  }
})

// case: S-188.16
it('resumes an interrupted job using the committed dispatch generation once', async () => {
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-interrupted-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
  const run = await engine.createRun({
    spec: { name: 'resume', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  const job = run.jobs[0]!
  const stale = await engine.nextJob()
  await engine.markJobStarted(run.id, job.id)
  await engine.markJobInterrupted(run.id, job.id)
  await engine.resumeInterruptedJobs()
  const resumed = await engine.nextJob()
  expect(resumed?.queuedSequence).toBeGreaterThan(stale!.queuedSequence!)
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, stale!.queuedSequence)).resolves.toBe(false)
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, resumed!.queuedSequence)).resolves.toBe(true)
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, resumed!.queuedSequence)).resolves.toBe(false)
  await engine.dispose()
})

// case: S-188.14
it('resumes abandoned process recovery before finalizing its dependents', async () => {
  vi.useFakeTimers()
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-recovery-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const owner = new WorkflowEngine(options), observer = new WorkflowEngine(options)
  const termination = vi.spyOn(observer as unknown as {
    terminateOwnedProcesses(run: unknown, jobs: string[]): Promise<void>
  }, 'terminateOwnedProcesses')
  try {
    const step = { name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }
    const run = await owner.createRun({
      spec: { name: 'recovery', version: '1.0.0', on: { manual: true }, jobs: {
        first: { runsOn: 'local', steps: [step] },
        second: { runsOn: 'local', needs: ['first'], steps: [step] },
      } }, trigger: { type: 'manual' },
    })
    const job = run.jobs[0]!, firstStep = job.steps[0]!
    await owner.markJobStarted(run.id, job.id)
    await owner.markStepStarted(run.id, job.id, firstStep.id)
    await owner.recordStepProcessIdentity(run.id, job.id, firstStep.id, { pid: 12345, startTime: 'fixture' })
    await vi.advanceTimersByTimeAsync(45001)
    termination.mockImplementationOnce(async (committed) => {
      expect((committed as { jobs: unknown[] }).jobs[0]).toMatchObject({ status: 'running', recoveryPending: true, terminationPending: true,
        steps: [{ status: 'running', processIdentity: { pid: 12345, startTime: 'fixture' } }] })
      throw new Error('simulated recovery interruption')
    })
    await observer.renewDaemonLease()
    await expect(observer.reconcileAbandonedRuns()).rejects.toThrow('simulated recovery interruption')
    expect(await observer.getRun(run.id)).toMatchObject({ status: 'running', jobs: [{ status: 'running', recoveryPending: true,
      terminationPending: true, steps: [{ status: 'running', processIdentity: { pid: 12345 } }] }, { status: 'queued' }] })
    await expect(observer.cancelRun(run.id)).rejects.toThrow('Workflow recovery is pending')
    expect(await observer.getRun(run.id)).toMatchObject({ status: 'running', jobs: [{ recoveryPending: true,
      terminationPending: true, steps: [{ status: 'running', processIdentity: { pid: 12345 } }] }, { status: 'queued' }] })
    termination.mockResolvedValueOnce()
    await observer.renewDaemonLease()
    await observer.reconcileAbandonedRuns()
    expect(termination).toHaveBeenCalledTimes(2)
    expect(await observer.getRun(run.id)).toMatchObject({ status: 'failed', jobs: [
      { status: 'failed', steps: [{ status: 'failed', error: { details: { outcome: 'unknown' } } }] }, { status: 'cancelled' },
    ] })
    expect((await observer.getRun(run.id))?.jobs[0]?.recoveryPending).toBeUndefined()
  } finally {
    await Promise.all([owner.dispose(), observer.dispose()])
    vi.useRealTimers()
  }
})

// case: S-188.10
it('waits for the previous retry owner lease to expire before recovering its started attempt', async () => {
  vi.useFakeTimers()
  const cache = new InMemoryCache()
  const documentDatabase = new InMemoryDocumentDatabase()
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-owner-fixture',
    cache, storage: new InMemoryStorage(), documentDatabase, events: new InMemoryEventBus(),
    logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const original = new WorkflowEngine(options)
  const restarted = new WorkflowEngine(options)
  try {
    await original.cleanupStaleRuns()
    const run = await original.createRun({
      spec: { name: 'owner-fixture', version: '1.0.0', on: { manual: true }, jobs: {
        main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
      } }, trigger: { type: 'manual' },
    })
    const job = run.jobs[0]!
    await original.nextJob()
    await original.markJobStarted(run.id, job.id)
    await original.markJobFailed(run.id, job.id, new Error('network'), {
      code: 'FIXTURE_NETWORK', message: 'network', kind: 'network', source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1 })
    await vi.advanceTimersByTimeAsync(1)
    const retry = await original.nextJob()
    await original.markJobStarted(run.id, job.id, retry!.retryAttempt)
    await restarted.cleanupStaleRuns()
    expect(await restarted.getRun(run.id)).toMatchObject({ jobs: [{ status: 'running' }] })
    await vi.advanceTimersByTimeAsync(30000)
    await restarted.renewDaemonLease()
    await restarted.reconcileAbandonedRuns()
    await vi.advanceTimersByTimeAsync(15001)
    await restarted.renewDaemonLease()
    await restarted.reconcileAbandonedRuns()
    expect(await restarted.getRun(run.id)).toMatchObject({ status: 'failed' })
    expect(await restarted.nextJob()).toBeNull()
  } finally {
    await original.dispose()
    await restarted.dispose()
    vi.useRealTimers()
  }
})

// case: S-188.10
it('transfers retry ownership when an approval resumes on another runtime', async () => {
  vi.useFakeTimers()
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-resume-owner-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const first = new WorkflowEngine(options), second = new WorkflowEngine(options)
  const observer = new WorkflowEngine({ ...options, cache: new InMemoryCache() })
  try {
    await first.cleanupStaleRuns()
    const run = await first.createRun({
      spec: { name: 'resume-owner', version: '1.0.0', on: { manual: true }, jobs: {
        main: { runsOn: 'local', steps: [{ name: 'Approve', uses: 'builtin:approval' }] },
      } }, trigger: { type: 'manual' },
    })
    const job = run.jobs[0]!, step = job.steps[0]!
    await first.nextJob()
    await first.markJobStarted(run.id, job.id)
    await first.markJobFailed(run.id, job.id, new Error('network'), {
      code: 'FIXTURE_NETWORK', message: 'network', kind: 'network', source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1 })
    await vi.advanceTimersByTimeAsync(1)
    const retry = await first.nextJob()
    await first.markJobStarted(run.id, job.id, retry!.retryAttempt)
    await first.markStepStarted(run.id, job.id, step.id)
    await first.markStepWaitingApproval(run.id, job.id, step.id)
    await second.resolveApproval(run.id, job.id, step.id, 'approve')
    const resumed = await second.nextJob()
    await second.markJobStarted(run.id, job.id, undefined, undefined, resumed!.queuedSequence)
    expect(await second.getRun(run.id)).toMatchObject({ jobs: [{ retryIntent: { ownerInstanceId: second.instanceId } }] })
    await vi.advanceTimersByTimeAsync(30000)
    await second.renewDaemonLease()
    await second.reconcileAbandonedRuns()
    await vi.advanceTimersByTimeAsync(15001)
    await observer.renewDaemonLease()
    await observer.reconcileAbandonedRuns()
    expect(await observer.getRun(run.id)).toMatchObject({ status: 'running', jobs: [{ status: 'running' }] })
    await expect(first.markStepStarted(run.id, job.id, step.id)).rejects.toThrow('lease expired')
  } finally {
    await Promise.all([first.dispose(), second.dispose(), observer.dispose()])
    vi.useRealTimers()
  }
})

// case: S-188.11
it('reconciles completed jobs and dispatches their dependents after a crash', async () => {
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-dag-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const original = new WorkflowEngine(options)
  const restarted = new WorkflowEngine({ ...options, cache: new InMemoryCache() })
  const step = { name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }
  const run = await original.createRun({
    spec: { name: 'dag-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      first: { runsOn: 'local', steps: [step] },
      second: { runsOn: 'local', needs: ['first'], steps: [step] },
    } }, trigger: { type: 'manual' },
  })
  const first = run.jobs[0]!
  await original.nextJob()
  await original.markJobStarted(run.id, first.id)
  await original.getStateStore().updateRun(run.id, draft => {
    draft.jobs[0]!.status = 'success'
  })
  await restarted.cleanupStaleRuns()
  const next = await restarted.nextJob()
  expect(next?.jobId).toBe(run.jobs[1]!.id)
  await restarted.markJobStarted(run.id, next!.jobId)
  await restarted.markJobCompleted(run.id, next!.jobId)
  expect(await restarted.getRun(run.id)).toMatchObject({ status: 'success' })
  await original.dispose()
  await restarted.dispose()
})

// case: S-188.11
it('rejects stale dispatches after a dependency is reset', async () => {
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-dispatch-version-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
  const run = await engine.createRun({
    spec: { name: 'dispatch-version', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ name: 'Echo', uses: 'builtin:shell', with: { run: 'echo fixture' } }] },
    } }, trigger: { type: 'manual' },
  })
  const old = await engine.nextJob()
  const job = run.jobs[0]!
  await engine.getStateStore().updateRun(run.id, draft => {
    draft.jobs[0]!.blocked = true
    draft.jobs[0]!.eventSequence = draft.eventSequence
  })
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, old!.queuedSequence)).resolves.toBe(false)
  await engine.getStateStore().updateRun(run.id, draft => {
    draft.jobs[0]!.blocked = false
    draft.jobs[0]!.eventSequence = draft.eventSequence
  })
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, old!.queuedSequence)).resolves.toBe(false)
  const current = (await engine.getRun(run.id))!.jobs[0]!
  await expect(engine.markJobStarted(run.id, job.id, undefined, undefined, current.eventSequence)).resolves.toBe(true)
  await engine.dispose()
})

// case: S-188.13
it('rewinds the whole dependency closure after a gate decision', async () => {
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-gate-closure-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const engine = new WorkflowEngine(options)
  const run = await engine.createRun({
    spec: { name: 'gate-closure', version: '1.0.0', on: { manual: true }, jobs: {
      build: {
        runsOn: 'local',
        outputs: { passed: '${{ steps.impl.outputs.outputs.passed }}' },
        steps: [{ id: 'impl', name: 'Build', uses: 'builtin:shell', with: { run: 'echo fixture' } }],
      },
      review: { runsOn: 'local', needs: ['build'], steps: [{ id: 'gate', name: 'Gate', uses: 'builtin:gate', with: {
        decision: 'jobs.build.outputs.passed', routes: { false: { restartFrom: 'build' } }, default: 'continue', maxIterations: 3,
      } }] },
    } }, trigger: { type: 'manual' },
  })
  const backend = createWorkflowExecutionBackendFixture()
  backend.execute
    .mockResolvedValueOnce({ ok: true, data: { status: 'success', outputs: { passed: 'false' } }, executionTimeMs: 0 })
    .mockResolvedValueOnce({ ok: true, data: { status: 'success', outputs: { passed: 'true' } }, executionTimeMs: 0 })
  const worker = await createWorkflowWorker({
    engine, secretProvider: options.secretProvider, cliApi: {} as unknown as IEntityRegistry,
    logger: options.logger, platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: options.workspaceRoot, projectId: options.projectId, concurrency: 1,
  })
  const running = worker.start()
  try {
    await vi.waitFor(async () => expect(await engine.getRun(run.id)).toMatchObject({
      status: 'success', jobs: [{ status: 'success' }, { status: 'success' }],
    }), { timeout: 10000 })
    expect(backend.execute).toHaveBeenCalledTimes(2)
    expect((await engine.getRun(run.id))?.jobs.every((job) => !job.retryIntent)).toBe(true)
  } finally {
    await worker.stop()
    await running
    await engine.dispose()
  }
}, 15000)

// case: S-188.12
it('preserves accepted failures when retrying a later step', async () => {
  const options = {
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-accepted-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase: new InMemoryDocumentDatabase(),
    events: new InMemoryEventBus(), logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  }
  const engine = new WorkflowEngine(options)
  const step = { name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }
  const run = await engine.createRun({
    spec: { name: 'accepted-fixture', version: '1.0.0', on: { manual: true }, jobs: {
      main: { runsOn: 'local', steps: [{ ...step, continueOnError: true }, step] },
    } }, trigger: { type: 'manual' },
  })
  const job = run.jobs[0]!
  const [accepted, failed] = job.steps
  await engine.nextJob()
  await engine.markJobStarted(run.id, job.id)
  await engine.markStepStarted(run.id, job.id, accepted!.id)
  await engine.markStepFailed(run.id, job.id, accepted!.id, new Error('accepted'))
  await engine.markStepStarted(run.id, job.id, failed!.id)
  const error = new Error('network')
  await engine.markStepFailed(run.id, job.id, failed!.id, error)
  await engine.markJobFailed(run.id, job.id, error, {
    code: 'FIXTURE_NETWORK', message: 'network', kind: 'network', source: 'execution', transient: true, retrySafety: 'safe',
  }, { max: 1, initialIntervalMs: 1 }, failed!.id)
  const backend = createWorkflowExecutionBackendFixture()
  const worker = await createWorkflowWorker({
    engine, secretProvider: options.secretProvider, cliApi: {} as unknown as IEntityRegistry,
    logger: options.logger, platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: options.workspaceRoot, projectId: options.projectId, concurrency: 1,
  })
  const running = worker.start()
  try {
    await vi.waitFor(async () => expect(await engine.getRun(run.id)).toMatchObject({
      status: 'success', jobs: [{ steps: [{ status: 'failed' }, { status: 'success' }] }],
    }), { timeout: 10000 })
    expect(backend.execute).toHaveBeenCalledTimes(1)
  } finally {
    await worker.stop()
    await running
    await engine.dispose()
  }
}, 15000)

// case: S-188.8
it('preserves concurrent job outcomes written through separate runtime caches', async () => {
  const documentDatabase = new InMemoryDocumentDatabase()
  const storage = new InMemoryStorage()
  const createEngine = () => new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-cas-fixture',
    cache: new InMemoryCache(), storage, documentDatabase, events: new InMemoryEventBus(),
    logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
  const first = createEngine()
  const second = createEngine()
  const jobSpec = { runsOn: 'local' as const, steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }] }
  const run = await first.createRun({
    spec: { name: 'parallel-fixture', version: '1.0.0', on: { manual: true }, jobs: { a: jobSpec, b: jobSpec } },
    trigger: { type: 'manual' },
  })
  const [a, b] = run.jobs
  await first.markJobStarted(run.id, a!.id)
  await second.markJobStarted(run.id, b!.id)
  await first.markStepStarted(run.id, a!.id, a!.steps[0]!.id)
  await second.markStepStarted(run.id, b!.id, b!.steps[0]!.id)
  await Promise.all([
    first.markStepCompleted(run.id, a!.id, a!.steps[0]!.id, { value: 'a' }),
    second.markStepCompleted(run.id, b!.id, b!.steps[0]!.id, { value: 'b' }),
  ])
  await Promise.all([first.markJobCompleted(run.id, a!.id), second.markJobCompleted(run.id, b!.id)])
  expect(await first.getRun(run.id)).toMatchObject({
    status: 'success', jobs: [
      { status: 'success', steps: [{ status: 'success', outputs: { value: 'a' } }] },
      { status: 'success', steps: [{ status: 'success', outputs: { value: 'b' } }] },
    ],
  })
}, 15000)

// case: S-188.9
it('continues unrelated work when a due retry cannot resolve its secrets', async () => {
  const documentDatabase = new InMemoryDocumentDatabase()
  const secretProvider = new EnvSecretProvider()
  let unavailable = true
  const resolve = vi.spyOn(secretProvider, 'resolve').mockImplementation(async (names) => {
    if (unavailable && names.includes('BROKEN')) { throw new Error('fixture secret unavailable') }
    return Object.fromEntries(names.map((name) => [name, 'fixture-value']))
  })
  const logger = mockLogger()
  const backend = createWorkflowExecutionBackendFixture()
  const engine = new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-fairness-fixture',
    cache: new InMemoryCache(), storage: new InMemoryStorage(), documentDatabase,
    events: new InMemoryEventBus(), logger, secretProvider,
  })
  const spec = { name: 'fairness-fixture', version: '1.0.0', on: { manual: true as const }, jobs: {
    main: { runsOn: 'local' as const, steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }] },
  } }
  const retry = await engine.createRun({ spec: { ...spec, jobs: {
    main: { ...spec.jobs.main, secrets: ['BROKEN'] },
  } }, trigger: { type: 'manual' } })
  const job = retry.jobs[0]!
  expect(await engine.nextJob()).toMatchObject({ runId: retry.id })
  await engine.markJobStarted(retry.id, job.id)
  await engine.markJobFailed(retry.id, job.id, new Error('fixture failure'), {
    code: 'FIXTURE_NETWORK', message: 'fixture failure', kind: 'network',
    source: 'execution', transient: true, retrySafety: 'safe',
  }, { max: 1, initialIntervalMs: 1 })
  const other = await engine.createRun({ spec, trigger: { type: 'manual' } })
  const start = engine.markJobStarted.bind(engine)
  let rejectedAdmission = false
  const admission = vi.spyOn(engine, 'markJobStarted').mockImplementation(async (...args) => {
    if (args[0] === retry.id && args[2] !== undefined && !rejectedAdmission) {
      rejectedAdmission = true
      return false
    }
    return start(...args)
  })
  const reschedule = vi.spyOn(engine, 'rescheduleJob')
  await vi.waitFor(async () => {
    const intent = (await engine.getRun(retry.id))?.jobs[0]?.retryIntent
    expect(intent?.state).toBe('pending')
    expect(intent!.dueAt).toBeLessThanOrEqual(Date.now())
  })
  const worker = await createWorkflowWorker({
    engine, secretProvider, cliApi: {} as unknown as IEntityRegistry, logger,
    platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
    workspaceRoot: '/tmp/workflow-fairness-fixture', projectId: 'prj_0000000000000001', concurrency: 1,
  })
  const running = worker.start()
  try {
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledWith(['BROKEN']), { timeout: 5000 })
    await vi.waitFor(async () => expect(await engine.getRun(other.id)).toMatchObject({ status: 'success' }), { timeout: 10000 })
    expect(await engine.getRun(retry.id)).toMatchObject({ jobs: [{ retryIntent: { state: 'pending' } }] })
    unavailable = false
    await vi.waitFor(async () => expect(await engine.getRun(retry.id)).toMatchObject({ status: 'success' }), { timeout: 15000 })
    expect(reschedule).toHaveBeenCalledWith(expect.objectContaining({ runId: retry.id, retryAttempt: 1 }), 1000)
    expect(backend.execute).toHaveBeenCalledTimes(2)
  } finally {
    await worker.stop()
    await running
    await engine.dispose()
    admission.mockRestore()
    reschedule.mockRestore()
  }
}, 35000)

// case: S-188.1, S-188.2, S-188.4
it('executes only the failed step of a due durable retry and preserves cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-cas-worker-'))
  const logger = mockLogger()
  const secretProvider = new EnvSecretProvider()
  const backend = createWorkflowExecutionBackendFixture()
  const projectId = 'prj_0000000000000001'
  const documentDatabase = new InMemoryDocumentDatabase()
  const storage = new InMemoryStorage()
  const createEngine = () => new WorkflowEngine({
    projectId, workspaceRoot: root, cache: new InMemoryCache(), storage, documentDatabase,
    events: new InMemoryEventBus(), logger, secretProvider,
  })
  const original = createEngine()
  const spec = { name: 'durable-worker-fixture', version: '1.0.0', on: { manual: true as const }, jobs: {
    main: { runsOn: 'local' as const, steps: [
      { name: 'Prior success', uses: 'builtin:shell' as const, with: { run: 'echo first' } },
      { name: 'Retry target', uses: 'builtin:shell' as const, with: { run: 'echo retry' } },
    ] },
  } }
  const pending = async () => {
    const run = await original.createRun({ spec, trigger: { type: 'manual' } })
    const job = run.jobs[0]!
    const [prior, failed] = job.steps
    await original.markJobStarted(run.id, job.id)
    await original.markStepStarted(run.id, job.id, prior!.id)
    await original.markStepCompleted(run.id, job.id, prior!.id, { previous: 'output' })
    await original.markStepStarted(run.id, job.id, failed!.id)
    const error = new Error('fixture network failure')
    await original.markStepFailed(run.id, job.id, failed!.id, error)
    await original.markJobFailed(run.id, job.id, error, {
      code: 'FIXTURE_NETWORK', message: error.message, kind: 'network',
      source: 'execution', transient: true, retrySafety: 'safe',
    }, { max: 1, initialIntervalMs: 1000 }, failed!.id)
    return run
  }
  let stopWorker: (() => Promise<void>) | undefined
  let workerRun: Promise<void> | undefined
  try {
    const cancelled = await pending()
    await original.cancelRun(cancelled.id)
    const retried = await pending()
    await original.dispose()
    const engine = createEngine()
    const worker = await createWorkflowWorker({
      engine, secretProvider, logger, cliApi: {} as unknown as IEntityRegistry,
      platform: { executionBackend: backend.backend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot: root, projectId, concurrency: 1,
    })
    stopWorker = () => worker.stop()
    workerRun = worker.start()
    await vi.waitFor(async () => expect(await engine.getRun(retried.id)).toMatchObject({ status: 'success' }), { timeout: 10000 })
    expect(await engine.getRun(retried.id)).toMatchObject({ jobs: [{
      attempt: 2, steps: [{ status: 'success', outputs: { previous: 'output' } }, { status: 'success' }],
    }] })
    expect(await engine.getRun(cancelled.id)).toMatchObject({ status: 'cancelled' })
    expect(backend.execute).toHaveBeenCalledTimes(1)
    await expect(engine.nextJob()).resolves.toBeNull()
  } finally {
    await stopWorker?.()
    await workerRun
    await original.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

// case: S-188.7
it('keeps JSON history readable while rerun creates a separate document-backed run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kb-workflow-cas-history-'))
  const projectId = 'prj_0000000000000001'
  const cache = new InMemoryCache()
  const storage = new InMemoryStorage()
  const events = new InMemoryEventBus()
  const logger = mockLogger()
  const options = { projectId, workspaceRoot: root, cache, storage, events, logger, secretProvider: new EnvSecretProvider() }
  const platform = new PlatformContainer()
  platform.setAdapter('storage', storage)
  platform.setAdapter('logger', logger)
  const workflowService = new WorkflowService({ cliApi: {} as unknown as IEntityRegistry, platform, workspaceRoot: root })
  const spec = { name: 'legacy-cas-fixture', version: '1.0.0', on: { manual: true as const }, jobs: {
    main: { runsOn: 'local' as const, steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }] },
  } }
  try {
    const workflow = await workflowService.create(spec)
    const legacy = new WorkflowEngine(options)
    const old = await legacy.createRun({ spec, trigger: { type: 'manual' }, inputs: { source: 'old' }, metadata: { workflowId: workflow.id } })
    const current = new WorkflowEngine({ ...options, documentDatabase: new InMemoryDocumentDatabase() })
    await expect(current.nextJob()).resolves.toBeNull()
    expect(await current.listRuns()).toEqual([expect.objectContaining({ id: old.id, inputs: old.inputs, status: 'queued' })])
    await expect(current.markJobStarted(old.id, old.jobs[0]!.id)).resolves.toBe(false)
    const host = new WorkflowHostService({ engine: current, jobBroker: new JobBroker(current, logger, platform), logger, workflowService })
    const rerun = await host.rerunWorkflow(old.id, {})
    expect(rerun.runId).not.toBe(old.id)
    await expect(current.nextJob()).resolves.toMatchObject({ runId: rerun.runId })
    expect(await current.getRun(rerun.runId)).toMatchObject({ inputs: old.inputs })
    expect(await legacy.getRun(old.id)).toMatchObject({ inputs: old.inputs, status: 'queued' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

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
