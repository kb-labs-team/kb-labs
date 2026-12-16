import { describe, expect, it, vi } from 'vitest';
import { ActivityService } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { mockLogger } from '@kb-labs/shared-testing';
import { WorkflowEngine } from '../engine.js';
import { EnvSecretProvider } from '../secrets.js';

describe('workflow activity publication', () => {
  // case: S-188.7
  it('does not answer an approval from read only workflow history', async () => {
    const activityService = new ActivityService(new InMemoryDocumentDatabase());
    const options = {
      projectId: 'prj_0000000000000001', activityService, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(),
      storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger: mockLogger(),
    };
    const legacy = new WorkflowEngine(options);
    const run = await legacy.createRun({
      spec: { name: 'workflow', version: '1.0.0', on: { manual: true }, jobs: {
        build: { runsOn: 'local', steps: [{ name: 'Approve', uses: 'builtin:approval' }] },
      } }, trigger: { type: 'manual' },
    });
    const job = run.jobs[0]!, step = job.steps[0]!;
    await legacy.markJobStarted(run.id, job.id);
    await legacy.markStepStarted(run.id, job.id, step.id);
    await legacy.markStepWaitingApproval(run.id, job.id, step.id);
    const current = new WorkflowEngine({ ...options, documentDatabase: new InMemoryDocumentDatabase() });
    const execute = vi.spyOn(activityService, 'execute');
    await expect(current.answerActivityApproval({
      tenantId: 'local', projectId: options.projectId, actorId: 'human', actorType: 'human', permissions: ['*'],
    }, run.id, job.id, step.id, 'approve')).rejects.toThrow('unavailable');
    expect(execute).not.toHaveBeenCalled();
  });
  // case: S-354.7
  it('publishes explicit run and step links and preserves failed step history', async () => {
    const activityService = new ActivityService(new InMemoryDocumentDatabase());
    const engine = new WorkflowEngine({
      projectId: 'prj_0000000000000001', activityService, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(),
      storage: new InMemoryStorage(), events: new InMemoryEventBus(), logger: mockLogger(),
    });
    const run = await engine.createRun({
      spec: { name: 'workflow', version: '1.0.0', on: { manual: true }, jobs: {
        build: { runsOn: 'local', steps: [{ id: 'step', name: 'Step', uses: 'builtin:shell', with: { command: 'false' } }] },
      } }, trigger: { type: 'manual' },
    });
    const job = run.jobs[0]!;
    const step = job.steps[0]!;
    await engine.markJobStarted(run.id, job.id);
    await engine.markStepStarted(run.id, job.id, step.id);
    await engine.markStepFailed(run.id, job.id, step.id, new Error('failed'));
    const current = await engine.getRun(run.id);
    expect(current?.activityId).toBeTruthy();
    expect(current?.jobs[0]?.steps[0]?.activityId).toBeTruthy();
    const context = { tenantId: 'local', projectId: 'prj_0000000000000001', actorId: 'workflow:prj_0000000000000001', actorType: 'machine' as const, permissions: ['*'] };
    const children = await activityService.execute(context, 'activity.children', { parentId: current?.activityId });
    expect(children.records).toEqual([expect.objectContaining({ id: current?.jobs[0]?.steps[0]?.activityId, status: 'failed' })]);
  });
  // case: S-355.2
  it('delivers an accepted approval once and reconciles after restart', async () => {
    const activityService = new ActivityService(new InMemoryDocumentDatabase());
    const storage = new InMemoryStorage();
    const makeEngine = () => new WorkflowEngine({
      projectId: 'prj_0000000000000001', activityService, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(),
      storage, events: new InMemoryEventBus(), logger: mockLogger(),
    });
    let engine = makeEngine();
    const run = await engine.createRun({
      spec: { name: 'workflow', version: '1.0.0', on: { manual: true }, jobs: {
        build: { runsOn: 'local', steps: [{ id: 'approval', name: 'Approve', uses: 'builtin:approval' }] },
      } }, trigger: { type: 'manual' },
    });
    const job = run.jobs[0]!;
    const step = job.steps[0]!;
    await engine.markJobStarted(run.id, job.id);
    await engine.markStepStarted(run.id, job.id, step.id);
    await engine.markStepWaitingApproval(run.id, job.id, step.id);
    const requestId = (await engine.getRun(run.id))?.jobs[0]?.steps[0]?.approvalInteractionId;
    expect(requestId).toBeTruthy();
    await activityService.execute({
      tenantId: 'local', projectId: 'prj_0000000000000001', actorId: 'human', actorType: 'human', permissions: ['*'],
    }, 'activity.interaction.answer', { id: requestId, expectedVersion: 1, answer: { action: 'approve' }, requestKey: 'answer' });
    await engine.deliverActivityApprovals();
    engine = makeEngine();
    await engine.recoverActivityApprovals();
    await engine.deliverActivityApprovals();
    expect((await engine.getRun(run.id))?.jobs[0]?.steps[0]).toMatchObject({ status: 'success', outputs: { approved: true } });
  });

});
