import { describe, expect, it } from 'vitest'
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
