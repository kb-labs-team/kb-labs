import { describe, expect, it, vi } from 'vitest'
import { ActivityService } from '@kb-labs/core-platform'
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory'
import { mockLogger } from '@kb-labs/shared-testing'
import { WorkflowEngine } from '../engine.js'
import { EnvSecretProvider } from '../secrets.js'

const projectId = 'prj_0000000000000001'
const human = { tenantId: 'local', projectId, actorId: 'human', actorType: 'human' as const, permissions: ['*'] }
function setup() {
  const activityService = new ActivityService(new InMemoryDocumentDatabase())
  const storage = new InMemoryStorage()
  const cache = new InMemoryCache()
  const makeEngine = () => new WorkflowEngine({
    projectId, activityService, activityTenantId: 'local', secretProvider: new EnvSecretProvider(),
    cache, storage, events: new InMemoryEventBus(), logger: mockLogger(),
  })
  const create = (engine: WorkflowEngine) => engine.createRun({
    spec: { name: 'workflow', version: '1.0.0', on: { manual: true }, jobs: {
      build: { runsOn: 'local', steps: [
        { id: 'one', name: 'One', uses: 'builtin:shell', with: { command: 'true' } },
        { id: 'two', name: 'Two', uses: 'builtin:approval' },
      ] },
    } }, trigger: { type: 'manual' }, metadata: { workflowId: 'workflow' },
  })
  async function command(id: string, action: string, requestKey: string) {
    const read = await activityService.execute(human, 'activity.read', { id })
    if (read.record.recordType !== 'activity') { throw new Error('Expected activity') }
    return activityService.execute(human, 'activity.control', { id, action, requestKey, expectedVersion: read.record.version })
  }
  return { activityService, makeEngine, create, command }
}
describe('workflow Activity controls', () => {
  // case: S-361.4
  it('drops a terminal projection when its root Activity has expired', async () => {
    const { makeEngine, create, activityService } = setup()
    const engine = makeEngine(), run = await create(engine)
    await engine.cancelRun(run.id)
    const terminal = (await engine.getRun(run.id))!
    const read = vi.spyOn(activityService, 'execute').mockRejectedValueOnce(Object.assign(new Error('Expired'), { code: 'NOT_FOUND' }))
    const projection = engine as unknown as {
      reconcileTerminalActivity(run: typeof terminal): Promise<void>
      pendingActivityProjections: Set<string>
    }
    await projection.reconcileTerminalActivity(terminal)
    expect(projection.pendingActivityProjections.has(run.id)).toBe(false)
    read.mockRestore()
  })
  // case: S-188.14
  it('resumes interrupted jobs with the current event sequence', async () => {
    const { makeEngine, create } = setup()
    const engine = makeEngine(), run = await create(engine)
    const store = (engine as unknown as { stateStore: {
      updateRun(id: string, mutate: (draft: { jobs: Array<{ status: string; eventSequence: number }>; eventSequence: number }) => void): Promise<unknown>
    } }).stateStore
    await store.updateRun(run.id, draft => { draft.jobs[0]!.status = 'interrupted'; draft.jobs[0]!.eventSequence = -1 })
    await engine.resumeInterruptedJobs()
    const resumed = (await engine.getRun(run.id))!
    expect(resumed.jobs[0]?.status).toBe('queued')
    expect(resumed.jobs[0]?.eventSequence).toBe(resumed.eventSequence)
  })
  // case: S-361.4
  it('treats an expired child Activity as already reconciled', async () => {
    const { makeEngine, create, activityService } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!, step = job.steps[0]!
    const store = (engine as unknown as { stateStore: {
      updateStep(runId: string, jobId: string, stepId: string, mutate: (draft: { activityId?: string }) => void): Promise<unknown>
    } }).stateStore
    await store.updateStep(run.id, job.id, step.id, draft => { draft.activityId = 'expired-child' })
    const read = vi.spyOn(activityService, 'execute').mockRejectedValueOnce(Object.assign(new Error('Expired'), { code: 'NOT_FOUND' }))
    const projection = engine as unknown as { publishStepActivity(runId: string, jobId: string, stepId: string, status: 'failed'): Promise<void> }
    await expect(projection.publishStepActivity(run.id, job.id, step.id, 'failed')).resolves.toBeUndefined()
    read.mockRestore()
  })
  // case: S-361.3, S-361.6
  it('acknowledges cancellation committed before control publication was interrupted', async () => {
    const { makeEngine, create, command, activityService } = setup()
    const engine = makeEngine(), run = await create(engine)
    const receipt = await command(run.activityId!, 'cancel', 'cancel-before-interruption')
    await engine.cancelRun(run.id, receipt.id)
    expect(await engine.getRun(run.id)).toMatchObject({ status: 'cancelled', activityControlReceiptId: receipt.id })
    await engine.deliverActivityControls()
    expect(await activityService.execute(human, 'activity.read', { id: run.activityId })).toMatchObject({
      lastControl: { id: receipt.id, status: 'acknowledged' },
    })
  })
  // case: S-361.4
  it('repairs a legacy failed Activity when its outcome is unknown', async () => {
    const { makeEngine, create, activityService } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!, step = job.steps[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, step.id)
    await engine.markStepFailed(run.id, job.id, step.id, new Error('failure'))
    await engine.markJobFailed(run.id, job.id, new Error('failure'))
    const store = (engine as unknown as { stateStore: {
      updateRun(id: string, mutate: (draft: { jobs: Array<{ steps: Array<{ error?: { message?: string; details?: Record<string, unknown> } }> }> }) => void): Promise<unknown>
    } }).stateStore
    await store.updateRun(run.id, draft => { draft.jobs[0]!.steps[0]!.error = { message: 'Restarted', details: { terminationReason: 'daemon-restart' } } })
    const projection = engine as unknown as { reconcileTerminalActivity(run: NonNullable<Awaited<ReturnType<WorkflowEngine['getRun']>>>): Promise<void> }
    await projection.reconcileTerminalActivity((await engine.getRun(run.id))!)
    expect(await activityService.execute(human, 'activity.read', { id: run.activityId })).toMatchObject({
      record: { status: 'failed', supportedActions: [], outcome: expect.stringContaining('Inspect the external system') },
    })
  })
  // case: S-188.14
  it('does not carry recovery ownership into an explicit replay', async () => {
    const { makeEngine, create } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, job.steps[0]!.id)
    await engine.cleanupStaleRuns()
    const store = (engine as unknown as { stateStore: {
      updateRun(id: string, mutate: (draft: { jobs: Array<{ recoveryPending?: boolean; terminationPending?: boolean }> }) => void): Promise<unknown>
    } }).stateStore
    await store.updateRun(run.id, draft => { draft.jobs[0]!.recoveryPending = true; draft.jobs[0]!.terminationPending = true })
    const replay = await engine.replayRun(run.id)
    expect(replay).toBeTruthy()
    expect(replay?.jobs[0]?.recoveryPending).toBeUndefined()
    expect(replay?.jobs[0]?.terminationPending).toBeUndefined()
    expect(replay?.jobs[0]?.steps[0]?.processIdentity).toBeUndefined()
    expect(await engine.markJobStarted(replay!.id, replay!.jobs[0]!.id)).toBe(true)
  })
  // case: S-361.3, S-361.6
  it('rejects cancel while recovery owns the process', async () => {
    const { makeEngine, create, command, activityService } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!
    await engine.markJobStarted(run.id, job.id)
    const store = (engine as unknown as { stateStore: {
      updateRun(id: string, mutate: (draft: { jobs: Array<{ recoveryPending?: boolean }> }) => void): Promise<unknown>
    } }).stateStore
    await store.updateRun(run.id, draft => { draft.jobs[0]!.recoveryPending = true })
    const receipt = await command(run.activityId!, 'cancel', 'cancel-during-recovery')
    await engine.deliverActivityControls()
    expect(await activityService.execute(human, 'activity.read', { id: run.activityId })).toMatchObject({
      lastControl: { id: receipt.id, status: 'rejected' },
    })
    expect((await engine.getRun(run.id))?.jobs[0]?.recoveryPending).toBe(true)
  })
  // case: S-361.2
  it('pauses at a boundary and resumes without replaying finished steps', async () => {
    const { makeEngine, create, command, activityService } = setup()
    const engine = makeEngine()
    await engine.recoverActivityApprovals()
    const run = await create(engine)
    const job = run.jobs[0]!, first = job.steps[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, first.id)
    await command(run.activityId!, 'pause', 'pause')
    await engine.deliverActivityControls()
    await engine.markStepCompleted(run.id, job.id, first.id, {})
    expect(await engine.parkAtActivityBoundary(run.id, job.id)).toBe(true)
    await engine.deliverActivityControls()
    expect((await activityService.execute(human, 'activity.read', { id: run.activityId })).record).toMatchObject({ status: 'paused' })
    await command(run.activityId!, 'resume', 'resume')
    await engine.deliverActivityControls()
    const resumed = await engine.getRun(run.id)
    expect(resumed?.jobs[0]?.steps[0]?.status).toBe('success')
    expect(resumed?.jobs[0]?.status).toBe('queued')
    expect(await engine.markJobStarted(run.id, job.id)).toBe(true)
    expect(await engine.markStepStarted(run.id, job.id, job.steps[1]!.id)).toBe(true)
    expect((await engine.getRun(run.id))?.jobs[0]?.steps[0]?.status).toBe('success')
  })
  // case: S-361.3
  it('cancels a waiting approval and rejects a late answer', async () => {
    const { makeEngine, create, command, activityService } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!, step = job.steps[1]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepWaitingApproval(run.id, job.id, step.id)
    const requestId = (await engine.getRun(run.id))!.jobs[0]!.steps[1]!.approvalInteractionId!
    await command(run.activityId!, 'cancel', 'cancel')
    await engine.deliverActivityControls()
    expect((await engine.getRun(run.id))?.status).toBe('cancelled')
    await expect(activityService.execute(human, 'activity.interaction.answer', {
      id: requestId, expectedVersion: 1, answer: { action: 'approve' }, requestKey: 'late',
    })).rejects.toMatchObject({ code: 'CONFLICT' })
  })
  // case: S-361.4, S-361.6
  it('does not offer Activity retry for an interrupted step with an unknown outcome', async () => {
    const { makeEngine, create, activityService } = setup()
    const engine = makeEngine(), run = await create(engine)
    const job = run.jobs[0]!, step = job.steps[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, step.id)
    await engine.cleanupStaleRuns()
    const recovered = await engine.getRun(run.id)
    expect(recovered?.jobs[0]?.steps[0]?.error?.details).toMatchObject({ outcome: 'unknown' })
    const activity = await activityService.execute(human, 'activity.read', { id: run.activityId })
    expect(activity).toMatchObject({ record: { status: 'failed' }, actions: [] })
    expect(activity).toMatchObject({ record: { outcome: expect.stringContaining('Inspect the external system') } })
    if (activity.record.recordType !== 'activity') { throw new Error('Expected activity') }
    await expect(activityService.execute(human, 'activity.control', {
      id: run.activityId, action: 'retry', requestKey: 'unknown-retry', expectedVersion: activity.record.version,
    })).rejects.toMatchObject({ code: 'CONFLICT' })
    await engine.cleanupStaleRuns()
    expect((await engine.getRun(run.id))?.jobs[0]?.steps[0]?.status).toBe('failed')
  })

  // case: S-361.4, S-361.6
  it('rejects a pending retry when the persisted outcome becomes unknown', async () => {
    const { makeEngine, create, command, activityService } = setup()
    const engine = makeEngine(), run = await create(engine), job = run.jobs[0]!, step = job.steps[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, step.id)
    await engine.markStepFailed(run.id, job.id, step.id, new Error('failure'))
    await engine.markJobFailed(run.id, job.id, new Error('failure'))
    const receipt = await command(run.activityId!, 'retry', 'pending-retry')
    const store = (engine as unknown as { stateStore: {
      updateRun(id: string, mutate: (draft: { jobs: Array<{ steps: Array<{ error?: { message?: string; details?: Record<string, unknown> } }> }> }) => void): Promise<unknown>
    } }).stateStore
    await store.updateRun(run.id, draft => { draft.jobs[0]!.steps[0]!.error = { message: 'Interrupted', details: { outcome: 'unknown' } } })
    await engine.deliverActivityControls()
    const pulled = await activityService.execute({ ...human, actorId: 'workflow:' + projectId, actorType: 'machine' }, 'activity.control.pull', {})
    expect(pulled.records).toHaveLength(0)
    const children = await activityService.execute(human, 'activity.children', { parentId: run.activityId })
    expect(children.records.filter(record => record.recordType === 'activity'
      && record.references.some(ref => ref.entityRef?.kind === 'workflow-run'))).toHaveLength(0)
    expect(await activityService.execute(human, 'activity.read', { id: run.activityId })).toMatchObject({
      lastControl: { id: receipt.id, status: 'rejected' },
    })
    expect(receipt.status).toBe('pending')
  })

  // case: S-361.4, S-361.6
  it('recovers a pending retry once with a linked real run', async () => {
    const { makeEngine, create, command, activityService } = setup()
    let engine = makeEngine()
    const run = await create(engine)
    const job = run.jobs[0]!, step = job.steps[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markStepStarted(run.id, job.id, step.id)
    await engine.markStepFailed(run.id, job.id, step.id, new Error('failure'))
    await engine.markJobFailed(run.id, job.id, new Error('failure'))
    const receipt = await command(run.activityId!, 'retry', 'retry')
    engine = makeEngine()
    await engine.deliverActivityControls()
    await engine.deliverActivityControls()
    const pulled = await activityService.execute({ ...human, actorId: 'workflow:' + projectId, actorType: 'machine' }, 'activity.control.pull', {})
    expect(pulled.records).toHaveLength(0)
    const children = await activityService.execute(human, 'activity.children', { parentId: run.activityId })
    const attempts = children.records.filter(r => r.recordType === 'activity' && r.references.some(ref => ref.entityRef?.kind === 'workflow-run'))
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.id).not.toBe(run.activityId)
    const attemptRef = attempts[0]?.references.find(ref => ref.entityRef?.kind === 'workflow-run')?.entityRef
    expect(attemptRef?.id).toBe(receipt.id.replace(/^command-/, ''))
    expect(await engine.getRun(attemptRef!.id)).toMatchObject({ status: 'queued', activityId: attempts[0]?.id })
    expect(receipt.action).toBe('retry')
    expect((await engine.getRun(run.id))?.status).toBe('failed')
  })
})
