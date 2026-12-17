import { describe, expect, it } from 'vitest';
import { ActivityService } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { mockLogger } from '@kb-labs/shared-testing';
import { WorkflowEngine } from '../engine.js';
import { EnvSecretProvider } from '../secrets.js';

describe('workflow activity progress', () => {
  // case: S-361.5
  it('publishes schedule changes in the requested tenant and project', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const engine = new WorkflowEngine({
      projectId: 'prj_0000000000000001', activityService: service, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(), storage: new InMemoryStorage(),
      events: new InMemoryEventBus(), logger: mockLogger(),
    });
    await engine.publishCronChange('nightly', 'Nightly', false, 'tenant');
    const context = { tenantId: 'tenant', projectId: 'prj_0000000000000001', actorId: 'human', actorType: 'human' as const, permissions: ['*'] };
    const history = await service.execute(context, 'activity.snapshot', { view: 'history' });
    expect(history.records).toEqual([expect.objectContaining({
      type: 'workflow.cron.disabled', summary: 'Schedule Nightly disabled',
      references: [{ label: 'Nightly', entityRef: { kind: 'workflow-cron', id: 'nightly' } }],
    })]);
    const other = await service.execute({ ...context, projectId: 'prj_0000000000000002' }, 'activity.snapshot', { view: 'history' });
    expect(other.records).toHaveLength(0);
    const otherTenant = await service.execute({ ...context, tenantId: 'local' }, 'activity.snapshot', { view: 'history' });
    expect(otherTenant.records).toHaveLength(0);
  });
  // case: S-361.1
  it('reports real finished steps and waiting on the same root', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const engine = new WorkflowEngine({
      projectId: 'prj_0000000000000001', activityService: service, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(), storage: new InMemoryStorage(),
      events: new InMemoryEventBus(), logger: mockLogger(),
    });
    const run = await engine.createRun({ spec: {
      name: 'Progress', version: '1.0.0', on: { manual: true }, jobs: { main: { runsOn: 'local', steps: [
        { id: 'first', name: 'First', uses: 'builtin:shell' },
        { id: 'approval', name: 'Approval', uses: 'builtin:approval' },
        { id: 'last', name: 'Last', uses: 'builtin:shell' },
      ] } },
    }, trigger: { type: 'manual' } });
    const job = run.jobs[0]!;
    const context = { tenantId: 'local', projectId: 'prj_0000000000000001', actorId: 'workflow:prj_0000000000000001', actorType: 'machine' as const, permissions: ['*'] };
    const root = async () => (await service.execute(context, 'activity.read', { id: run.activityId })).record;
    expect(await root()).toMatchObject({ progress: { completed: 0, total: 3 } });
    await engine.markJobStarted(run.id, job.id);
    await engine.markStepStarted(run.id, job.id, job.steps[0]!.id);
    await engine.markStepCompleted(run.id, job.id, job.steps[0]!.id);
    await engine.markStepWaitingApproval(run.id, job.id, job.steps[1]!.id);
    expect(await root()).toMatchObject({ status: 'waiting', progress: { completed: 1, total: 3 } });
    await engine.resolveApproval(run.id, job.id, job.steps[1]!.id, 'approve');
    await engine.markJobStarted(run.id, job.id);
    await engine.markStepStarted(run.id, job.id, job.steps[2]!.id);
    await engine.markStepCompleted(run.id, job.id, job.steps[2]!.id);
    await engine.markJobCompleted(run.id, job.id);
    expect(await root()).toMatchObject({ status: 'completed', progress: { completed: 3, total: 3 } });
  });

  // case: S-361.3
  it('cancels parked steps and makes a late approval unusable', async () => {
    const service = new ActivityService(new InMemoryDocumentDatabase());
    const engine = new WorkflowEngine({
      projectId: 'prj_0000000000000001', activityService: service, activityTenantId: 'local',
      secretProvider: new EnvSecretProvider(), cache: new InMemoryCache(), storage: new InMemoryStorage(),
      events: new InMemoryEventBus(), logger: mockLogger(),
    });
    const run = await engine.createRun({ spec: {
      name: 'Approval', version: '1.0.0', on: { manual: true }, jobs: { main: { runsOn: 'local', steps: [
        { id: 'approval', name: 'Approval', uses: 'builtin:approval' },
        { id: 'last', name: 'Last', uses: 'builtin:shell' },
      ] } },
    }, trigger: { type: 'manual' } });
    const job = run.jobs[0]!;
    const step = job.steps[0]!;
    await engine.markJobStarted(run.id, job.id);
    await engine.markStepWaitingApproval(run.id, job.id, step.id);
    const current = await engine.getRun(run.id);
    const requestId = current?.jobs[0]?.steps[0]?.approvalInteractionId;
    await engine.cancelRun(run.id);
    const cancelled = await engine.getRun(run.id);
    expect(cancelled?.jobs[0]?.steps[0]?.status).toBe('cancelled');
    await expect(engine.resolveApproval(run.id, job.id, step.id, 'approve')).rejects.toThrow();
    const context = { tenantId: 'local', projectId: 'prj_0000000000000001', actorId: 'human', actorType: 'human' as const, permissions: ['*'] };
    await expect(service.execute(context, 'activity.interaction.answer', {
      id: requestId, expectedVersion: 1, answer: { action: 'approve' }, requestKey: 'late',
    })).rejects.toThrow();
    const children = await service.execute(context, 'activity.children', { parentId: run.activityId });
    expect(children.records.every(record => record.status !== 'running' && record.status !== 'waiting')).toBe(true);
  });
});
