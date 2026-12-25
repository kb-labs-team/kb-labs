import { describe, expect, it, vi } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { HostCallDispatcher, type IAgentSocket } from '../dispatcher.js';
import {
  ExecutionLeaseQueue,
  LeaseOwnershipError,
  StaleLeaseEpochError,
  buildAdminNodeOnboardingBundle,
} from '../lease-queue.js';

function makeMockSocket(): IAgentSocket {
  return { send: vi.fn() };
}

describe('buildAdminNodeOnboardingBundle', () => {
  // case: S-421.1
  it('references $KB_ENROLL_TOKEN without embedding any raw kbl_enroll_ secret token or fake --token flag', () => {
    const bundle = buildAdminNodeOnboardingBundle({
      gatewayPublicUrl: 'https://gw.example.com/',
      namespaceId: 'ns-prod',
    });

    expect(bundle.tokenEnvSnippet).toBe('export KB_ENROLL_TOKEN="<paste-single-use-token>"');
    expect(bundle.enrollCommand).toContain('$KB_ENROLL_TOKEN');
    expect(bundle.enrollCommand).toContain('kb-host-agent enroll --gateway-url "https://gw.example.com" --namespace "ns-prod"');
    expect(bundle.enrollCommand).toContain('--connect');
    expect(bundle.enrollCommand).not.toContain('--token');
    expect(bundle.enrollCommand).not.toMatch(/kbl_enroll_[A-Za-z0-9_-]+/);
    expect(bundle.agentPrompt).toContain('$KB_ENROLL_TOKEN');
    expect(bundle.agentPrompt).toContain('kb-host-agent enroll');
    expect(bundle.agentPrompt).toContain('kb-host-agent enroll --gateway-url "https://gw.example.com" --namespace "ns-prod" --workspace "/srv/kb-node/workspaces" --connect');
    expect(bundle.agentPrompt).toContain('POST https://gw.example.com/hosts/register');
    expect(bundle.agentPrompt).not.toContain('--token');
    expect(bundle.agentPrompt).not.toMatch(/kbl_enroll_[A-Za-z0-9_-]+/);
    expect(bundle.docsUrl).toContain('https://gw.example.com');
  });

  // case: S-421.1
  it('returns localized Russian onboarding bundle without leaking secrets or fake --token flags', () => {
    const bundle = buildAdminNodeOnboardingBundle({
      gatewayPublicUrl: 'https://gw.example.com/',
      namespaceId: 'ns-ru',
      locale: 'ru',
    });

    expect(bundle.tokenEnvSnippet).toBe('export KB_ENROLL_TOKEN="<вставьте-одноразовый-токен>"');
    expect(bundle.enrollCommand).toContain('kb-host-agent enroll');
    expect(bundle.enrollCommand).toContain('--connect');
    expect(bundle.agentPrompt).toContain('Зарегистрируй и подключи этот хост');
    expect(bundle.agentPrompt).toContain('$KB_ENROLL_TOKEN');
    expect(bundle.agentPrompt).toContain('kb-host-agent enroll --gateway-url "https://gw.example.com" --namespace "ns-ru" --workspace "/srv/kb-node/workspaces" --connect');
    expect(bundle.agentPrompt).not.toContain('--token');
    expect(bundle.agentPrompt).not.toMatch(/kbl_enroll_[A-Za-z0-9_-]+/);
  });
});

describe('ExecutionLeaseQueue & HostCallDispatcher draining', () => {
  // case: S-421.2
  it('claims leases only for assigned projects, honors sticky affinity, fans out clean-ref tasks, and fences stale epochs', async () => {
    const docs = createInMemoryDocumentDatabase();
    let now = 1_700_000_000_000;
    const queue = new ExecutionLeaseQueue({ docs, now: () => now++ });

    const mlInteractive = await queue.enqueue({
      namespaceId: 'ns-1',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: { prompt: 'train model' },
    });

    const mlFollowup = await queue.enqueue({
      namespaceId: 'ns-1',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: { prompt: 'evaluate model' },
    });

    const reactBuild = await queue.enqueue({
      namespaceId: 'ns-1',
      projectId: 'proj-react',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'build',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { ref: 'main' },
    });

    // React node cannot claim ML tasks
    const reactClaim = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-cpu-1',
      assignedProjectIds: ['proj-react'],
    });
    expect(reactClaim?.taskId).toBe(reactBuild.taskId);
    expect(reactClaim?.epoch).toBeGreaterThan(0);

    // First GPU node claims sticky interactive task for proj-ml
    const gpu1Claim = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-gpu-1',
      assignedProjectIds: ['proj-ml'],
    });
    expect(gpu1Claim?.taskId).toBe(mlInteractive.taskId);
    expect(gpu1Claim?.epoch).toBeGreaterThan(0);

    // Second GPU node must NOT steal sticky follow-up while node-gpu-1 holds affinity
    const gpu2StickyAttempt = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-gpu-2',
      assignedProjectIds: ['proj-ml'],
    });
    expect(gpu2StickyAttempt).toBeNull();

    // Non-sticky clean-ref task DOES fan out to node-gpu-2
    const mlCleanRef = await queue.enqueue({
      namespaceId: 'ns-1',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'eval',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { ref: 'main' },
    });
    const gpu2CleanClaim = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-gpu-2',
      assignedProjectIds: ['proj-ml'],
    });
    expect(gpu2CleanClaim?.taskId).toBe(mlCleanRef.taskId);
    expect(gpu2CleanClaim?.assignedHostId).toBe('node-gpu-2');

    // node-gpu-1 claims follow-up because it holds sticky affinity
    const gpu1Followup = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-gpu-1',
      assignedProjectIds: ['proj-ml'],
    });
    expect(gpu1Followup?.taskId).toBe(mlFollowup.taskId);

    // Wrong epoch is rejected with StaleLeaseEpochError
    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-1',
        projectId: 'proj-ml',
        hostId: 'node-gpu-1',
        leaseId: gpu1Claim!.leaseId,
        epoch: gpu1Claim!.epoch - 1,
        result: { ok: false },
      }),
    ).rejects.toThrow(StaleLeaseEpochError);

    // Correct epoch commits successfully and persists snapshot metadata
    const committed = await queue.commitLeaseResult({
      namespaceId: 'ns-1',
      projectId: 'proj-ml',
      hostId: 'node-gpu-1',
      leaseId: gpu1Claim!.leaseId,
      epoch: gpu1Claim!.epoch,
      s3SnapshotKey: 's3://kb/proj-ml/rev-1.tar.zst',
      workspaceRevision: 'rev-1',
      result: { ok: true },
    });
    expect(committed.status).toBe('completed');
    expect(committed.s3SnapshotKey).toBe('s3://kb/proj-ml/rev-1.tar.zst');
  });

  // case: S-421.3
  it('drains host in dispatcher and lease queue, fences active leases, propagates S3 revision, and fails over to another assigned node', async () => {
    const dispatcher = new HostCallDispatcher();
    dispatcher.registerConnection('node-a', 'ns-1', makeMockSocket(), ['execution'], {
      projectIds: ['proj-ml'],
    });
    dispatcher.registerConnection('node-b', 'ns-1', makeMockSocket(), ['execution'], {
      projectIds: ['proj-ml'],
    });

    dispatcher.setDraining('node-a', 'ns-1', true);
    expect(dispatcher.isDraining('node-a', 'ns-1')).toBe(true);
    expect(dispatcher.firstHost('ns-1')).toBe('node-b');
    expect(dispatcher.firstHostWithCapability('ns-1', 'execution')).toBe('node-b');
    expect(dispatcher.firstHostForProject('ns-1', 'proj-ml', 'execution')).toEqual({
      ok: true,
      hostId: 'node-b',
    });

    dispatcher.updateProjectAssignments('node-b', 'ns-1', ['proj-react']);
    expect(
      dispatcher.firstHostForProject('ns-1', 'proj-ml', 'execution', {
        requireExplicitProjectMatch: true,
      }),
    ).toEqual({ ok: false, reason: 'no_project_host' });
    expect(dispatcher.firstHostForProject('ns-1', 'proj-react', 'execution')).toEqual({
      ok: true,
      hostId: 'node-b',
    });

    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    const task = await queue.enqueue({
      namespaceId: 'ns-1',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: { prompt: 'checkpoint work' },
    });

    const leaseA = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-a',
      assignedProjectIds: ['proj-ml'],
    });
    expect(leaseA?.assignedHostId).toBe('node-a');

    const drainResult = await queue.drainHost({
      namespaceId: 'ns-1',
      hostId: 'node-a',
      s3SnapshotKey: 's3://kb/proj-ml/rev-42.tar.zst',
      workspaceRevision: 'rev-42',
    });
    expect(drainResult.requeuedTaskIds).toContain(task.taskId);

    // Draining node-a cannot claim new leases
    expect(
      await queue.claimNextForHost({
        namespaceId: 'ns-1',
        hostId: 'node-a',
        assignedProjectIds: ['proj-ml'],
      }),
    ).toBeNull();

    // Late commit from node-a with old epoch is rejected with STALE_LEASE_EPOCH
    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-1',
        projectId: 'proj-ml',
        hostId: 'node-a',
        leaseId: leaseA!.leaseId,
        epoch: leaseA!.epoch,
        result: { stale: true },
      }),
    ).rejects.toMatchObject({ code: 'STALE_LEASE_EPOCH' });

    // node-b resumes with strictly higher epoch and confirmed S3 revision
    const leaseB = await queue.claimNextForHost({
      namespaceId: 'ns-1',
      hostId: 'node-b',
      assignedProjectIds: ['proj-ml'],
    });
    expect(leaseB?.taskId).toBe(task.taskId);
    expect(leaseB?.assignedHostId).toBe('node-b');
    expect(leaseB!.epoch).toBeGreaterThan(leaseA!.epoch);
    expect(leaseB?.s3SnapshotKey).toBe('s3://kb/proj-ml/rev-42.tar.zst');
    expect(leaseB?.workspaceRevision).toBe('rev-42');
  });

  // case: S-422.2
  it('persists queued workflow tasks durably while 0 nodes are online and completes once an assigned node connects without duplicate execution', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queueBeforeRestart = new ExecutionLeaseQueue({ docs });

    const queued = await queueBeforeRestart.enqueue({
      namespaceId: 'ns-mobile',
      projectId: 'proj-app',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'deploy',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { env: 'staging' },
    });
    expect(queued.status).toBe('queued');

    // Simulate Control Plane restart sharing durable document DB
    const queueAfterRestart = new ExecutionLeaseQueue({ docs });
    const persisted = await queueAfterRestart.getTask(queued.taskId);
    expect(persisted?.status).toBe('queued');

    const claimed = await queueAfterRestart.claimNextForHost({
      namespaceId: 'ns-mobile',
      hostId: 'node-app-1',
      assignedProjectIds: ['proj-app'],
    });
    expect(claimed?.taskId).toBe(queued.taskId);

    // Second node sees no duplicate work
    const duplicate = await queueAfterRestart.claimNextForHost({
      namespaceId: 'ns-mobile',
      hostId: 'node-app-2',
      assignedProjectIds: ['proj-app'],
    });
    expect(duplicate).toBeNull();

    const completed = await queueAfterRestart.commitLeaseResult({
      namespaceId: 'ns-mobile',
      projectId: 'proj-app',
      hostId: 'node-app-1',
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      result: { deployed: true },
    });
    expect(completed.status).toBe('completed');

    // Idempotent duplicate commit for the same winning lease & epoch succeeds (`P2-2`)
    const retried = await queueAfterRestart.commitLeaseResult({
      namespaceId: 'ns-mobile',
      projectId: 'proj-app',
      hostId: 'node-app-1',
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      result: { deployed: true },
    });
    expect(retried.status).toBe('completed');
    expect(retried.result).toEqual({ deployed: true });

    // Duplicate commit with a mismatched epoch is still rejected
    await expect(
      queueAfterRestart.commitLeaseResult({
        namespaceId: 'ns-mobile',
        projectId: 'proj-app',
        hostId: 'node-app-1',
        leaseId: claimed!.leaseId,
        epoch: claimed!.epoch + 1,
        result: { deployed: true },
      }),
    ).rejects.toThrow(StaleLeaseEpochError);
  });

  // case: S-421.2
  it('serializes concurrent claimNextForHost calls so no task is ever double-claimed', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    const task = await queue.enqueue({
      namespaceId: 'ns-race',
      projectId: 'proj-race',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'build',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { ref: 'main' },
    });

    const results = await Promise.all([
      queue.claimNextForHost({
        namespaceId: 'ns-race',
        hostId: 'node-1',
        assignedProjectIds: ['proj-race'],
      }),
      queue.claimNextForHost({
        namespaceId: 'ns-race',
        hostId: 'node-2',
        assignedProjectIds: ['proj-race'],
      }),
      queue.claimNextForHost({
        namespaceId: 'ns-race',
        hostId: 'node-3',
        assignedProjectIds: ['proj-race'],
      }),
    ]);

    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.taskId).toBe(task.taskId);
  });

  // case: S-421.2
  it('rejects commitLeaseResult on namespace, project, or assignedHostId mismatch with LeaseOwnershipError', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    await queue.enqueue({
      namespaceId: 'ns-owner',
      projectId: 'proj-a',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });

    const lease = await queue.claimNextForHost({
      namespaceId: 'ns-owner',
      hostId: 'node-good',
      assignedProjectIds: ['proj-a'],
    });
    expect(lease).not.toBeNull();

    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-other',
        projectId: 'proj-a',
        hostId: 'node-good',
        leaseId: lease!.leaseId,
        epoch: lease!.epoch,
        result: { spoof: true },
      }),
    ).rejects.toThrow(LeaseOwnershipError);

    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-owner',
        projectId: 'proj-other',
        hostId: 'node-good',
        leaseId: lease!.leaseId,
        epoch: lease!.epoch,
        result: { spoof: true },
      }),
    ).rejects.toThrow(LeaseOwnershipError);

    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-owner',
        projectId: 'proj-a',
        hostId: 'node-attacker',
        leaseId: lease!.leaseId,
        epoch: lease!.epoch,
        result: { spoof: true },
      }),
    ).rejects.toThrow(LeaseOwnershipError);
  });

  // case: S-421.2
  it('isolates clean-ref snapshots from interactive projectState and prevents older epochs from overwriting newer revisions', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    // Seed interactive snapshot at rev-10
    await queue.enqueue({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const interactive1 = await queue.claimNextForHost({
      namespaceId: 'ns-snap',
      hostId: 'node-1',
      assignedProjectIds: ['proj-ml'],
    });
    await queue.commitLeaseResult({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      hostId: 'node-1',
      leaseId: interactive1!.leaseId,
      epoch: interactive1!.epoch,
      s3SnapshotKey: 's3://kb/proj-ml/interactive-10.tar.zst',
      workspaceRevision: 'rev-10',
      result: { ok: true },
    });

    // Clean-ref task must NOT inherit or overwrite interactive snapshot
    await queue.enqueue({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'ci',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      s3SnapshotKey: 's3://kb/proj-ml/clean-ref-main.tar.zst',
      workspaceRevision: 'git-main',
    });
    const cleanLease = await queue.claimNextForHost({
      namespaceId: 'ns-snap',
      hostId: 'node-2',
      assignedProjectIds: ['proj-ml'],
    });
    expect(cleanLease?.s3SnapshotKey).toBe('s3://kb/proj-ml/clean-ref-main.tar.zst');
    expect(cleanLease?.workspaceRevision).toBe('git-main');

    await queue.commitLeaseResult({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      hostId: 'node-2',
      leaseId: cleanLease!.leaseId,
      epoch: cleanLease!.epoch,
      s3SnapshotKey: 's3://kb/proj-ml/clean-ref-output.tar.zst',
      workspaceRevision: 'git-out',
      result: { ok: true },
    });

    // Next interactive task still receives interactive-10, NOT clean-ref-output
    await queue.enqueue({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const interactive2 = await queue.claimNextForHost({
      namespaceId: 'ns-snap',
      hostId: 'node-1',
      assignedProjectIds: ['proj-ml'],
    });
    expect(interactive2?.s3SnapshotKey).toBe('s3://kb/proj-ml/interactive-10.tar.zst');
    expect(interactive2?.workspaceRevision).toBe('rev-10');

    // Concurrent older vs newer interactive commit: newer epoch wins, older cannot overwrite
    await queue.enqueue({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const interactive3 = await queue.claimNextForHost({
      namespaceId: 'ns-snap',
      hostId: 'node-1',
      assignedProjectIds: ['proj-ml'],
    });
    expect(interactive3!.epoch).toBeGreaterThan(interactive2!.epoch);

    await queue.commitLeaseResult({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      hostId: 'node-1',
      leaseId: interactive3!.leaseId,
      epoch: interactive3!.epoch,
      s3SnapshotKey: 's3://kb/proj-ml/interactive-30.tar.zst',
      workspaceRevision: 'rev-30',
      result: { ok: true },
    });

    await queue.commitLeaseResult({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      hostId: 'node-1',
      leaseId: interactive2!.leaseId,
      epoch: interactive2!.epoch,
      s3SnapshotKey: 's3://kb/proj-ml/interactive-20-late.tar.zst',
      workspaceRevision: 'rev-20-late',
      result: { ok: true },
    });

    await queue.enqueue({
      namespaceId: 'ns-snap',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const interactive4 = await queue.claimNextForHost({
      namespaceId: 'ns-snap',
      hostId: 'node-1',
      assignedProjectIds: ['proj-ml'],
    });
    expect(interactive4?.s3SnapshotKey).toBe('s3://kb/proj-ml/interactive-30.tar.zst');
    expect(interactive4?.workspaceRevision).toBe('rev-30');
  });

  // case: S-421.3
  it('drains both interactive and non-interactive tasks without applying one project snapshot to another', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    const taskA = await queue.enqueue({
      namespaceId: 'ns-drain',
      projectId: 'proj-a',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const taskB = await queue.enqueue({
      namespaceId: 'ns-drain',
      projectId: 'proj-b',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const cleanC = await queue.enqueue({
      namespaceId: 'ns-drain',
      projectId: 'proj-c',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'build',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      s3SnapshotKey: 's3://kb/proj-c/clean.tar.zst',
      workspaceRevision: 'git-c',
    });

    const leaseA = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-a',
      assignedProjectIds: ['proj-a'],
    });
    const leaseB = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-a',
      assignedProjectIds: ['proj-b'],
    });
    const leaseC = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-a',
      assignedProjectIds: ['proj-c'],
    });

    // Single snapshot passed with 3 affected projects must NOT bleed onto any other project
    const drainRes = await queue.drainHost({
      namespaceId: 'ns-drain',
      hostId: 'node-a',
      s3SnapshotKey: 's3://kb/wrong/shared.tar.zst',
      workspaceRevision: 'wrong-shared',
      projectSnapshots: {
        'proj-a': {
          s3SnapshotKey: 's3://kb/proj-a/rev-a.tar.zst',
          workspaceRevision: 'rev-a',
        },
      },
    });

    expect(drainRes.requeuedTaskIds).toContain(taskA.taskId);
    expect(drainRes.requeuedTaskIds).toContain(taskB.taskId);
    expect(drainRes.requeuedTaskIds).toContain(cleanC.taskId);
    expect(drainRes.releasedProjectIds).toEqual(['proj-a', 'proj-b', 'proj-c']);

    const nextA = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-b',
      assignedProjectIds: ['proj-a'],
    });
    const nextB = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-b',
      assignedProjectIds: ['proj-b'],
    });
    const nextC = await queue.claimNextForHost({
      namespaceId: 'ns-drain',
      hostId: 'node-b',
      assignedProjectIds: ['proj-c'],
    });

    expect(nextA?.s3SnapshotKey).toBe('s3://kb/proj-a/rev-a.tar.zst');
    expect(nextA?.workspaceRevision).toBe('rev-a');
    expect(nextB?.s3SnapshotKey).toBeUndefined();
    expect(nextB?.workspaceRevision).toBeUndefined();
    expect(nextC?.s3SnapshotKey).toBe('s3://kb/proj-c/clean.tar.zst');
    expect(nextC?.workspaceRevision).toBe('git-c');
    expect(nextA!.epoch).toBeGreaterThan(leaseA!.epoch);
    expect(nextB!.epoch).toBeGreaterThan(leaseB!.epoch);
    expect(nextC!.epoch).toBeGreaterThan(leaseC!.epoch);
  });

  // case: S-421.3
  it('fences and requeues active leases when project assignments are removed via fenceRemovedProjects', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    const taskRemoved = await queue.enqueue({
      namespaceId: 'ns-fence',
      projectId: 'proj-removed',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const taskKept = await queue.enqueue({
      namespaceId: 'ns-fence',
      projectId: 'proj-kept',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });

    const leaseRemoved = await queue.claimNextForHost({
      namespaceId: 'ns-fence',
      hostId: 'node-1',
      assignedProjectIds: ['proj-removed'],
    });
    const leaseKept = await queue.claimNextForHost({
      namespaceId: 'ns-fence',
      hostId: 'node-1',
      assignedProjectIds: ['proj-kept'],
    });

    const res = await queue.fenceRemovedProjects('ns-fence', 'node-1', ['proj-removed']);
    expect(res.requeuedTaskIds).toEqual([taskRemoved.taskId]);
    expect(res.releasedProjectIds).toEqual(['proj-removed']);

    // Old lease on removed project is fenced
    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-fence',
        projectId: 'proj-removed',
        hostId: 'node-1',
        leaseId: leaseRemoved!.leaseId,
        epoch: leaseRemoved!.epoch,
        result: { late: true },
      }),
    ).rejects.toThrow(StaleLeaseEpochError);

    // Another node can now claim the removed project task
    const resumed = await queue.claimNextForHost({
      namespaceId: 'ns-fence',
      hostId: 'node-2',
      assignedProjectIds: ['proj-removed'],
    });
    expect(resumed?.taskId).toBe(taskRemoved.taskId);
    expect(resumed!.epoch).toBeGreaterThan(leaseRemoved!.epoch);

    // Kept project task stays leased on node-1 and commits normally
    const committedKept = await queue.commitLeaseResult({
      namespaceId: 'ns-fence',
      projectId: 'proj-kept',
      hostId: 'node-1',
      leaseId: leaseKept!.leaseId,
      epoch: leaseKept!.epoch,
      result: { ok: true },
    });
    expect(committedKept.taskId).toBe(taskKept.taskId);
    expect(committedKept.status).toBe('completed');
  });

  // case: S-422.2
  it('expires stale leases and fails tasks after bounded maxAttempts retries', async () => {
    const docs = createInMemoryDocumentDatabase();
    let now = 1_000_000;
    const queue = new ExecutionLeaseQueue({
      docs,
      now: () => now,
      defaultLeaseDurationMs: 10_000,
      defaultMaxAttempts: 3,
    });

    const task = await queue.enqueue({
      namespaceId: 'ns-exp',
      projectId: 'proj-exp',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    // Attempt 1
    const c1 = await queue.claimNextForHost({
      namespaceId: 'ns-exp',
      hostId: 'node-1',
      assignedProjectIds: ['proj-exp'],
    });
    expect(c1?.leaseExpiresAt).toBe(now + 10_000);
    expect(c1?.attempts).toBe(1);

    // Before expiry: nothing reclaimed
    expect(await queue.expireStaleLeases(now + 9_999)).toEqual({
      requeuedTaskIds: [],
      failedTaskIds: [],
    });

    // At expiry: requeued and fenced
    now += 10_000;
    expect(await queue.expireStaleLeases()).toEqual({
      requeuedTaskIds: [task.taskId],
      failedTaskIds: [],
    });

    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-exp',
        projectId: 'proj-exp',
        hostId: 'node-1',
        leaseId: c1!.leaseId,
        epoch: c1!.epoch,
        result: { late: true },
      }),
    ).rejects.toThrow(StaleLeaseEpochError);

    // Attempt 2
    const c2 = await queue.claimNextForHost({
      namespaceId: 'ns-exp',
      hostId: 'node-2',
      assignedProjectIds: ['proj-exp'],
    });
    expect(c2?.attempts).toBe(2);
    now += 10_000;
    expect(await queue.expireStaleLeases()).toEqual({
      requeuedTaskIds: [task.taskId],
      failedTaskIds: [],
    });

    // Attempt 3 -> maxAttempts reached -> failed
    const c3 = await queue.claimNextForHost({
      namespaceId: 'ns-exp',
      hostId: 'node-3',
      assignedProjectIds: ['proj-exp'],
      leaseDurationMs: 5_000,
    });
    expect(c3?.attempts).toBe(3);
    expect(c3?.leaseExpiresAt).toBe(now + 5_000);

    now += 5_000;
    expect(await queue.expireStaleLeases()).toEqual({
      requeuedTaskIds: [],
      failedTaskIds: [task.taskId],
    });

    const finalTask = await queue.getTask(task.taskId);
    expect(finalTask?.status).toBe('failed');
    expect(finalTask?.failureReason).toBe('lease_expired_max_attempts');
    expect(
      await queue.claimNextForHost({
        namespaceId: 'ns-exp',
        hostId: 'node-4',
        assignedProjectIds: ['proj-exp'],
      }),
    ).toBeNull();
  });

  // case: S-422.2
  it('rejects commitLeaseResult when the lease has already expired even before expireStaleLeases runs', async () => {
    const docs = createInMemoryDocumentDatabase();
    let now = 2_000_000;
    const queue = new ExecutionLeaseQueue({
      docs,
      now: () => now,
      defaultLeaseDurationMs: 10_000,
    });

    await queue.enqueue({
      namespaceId: 'ns-late',
      projectId: 'proj-late',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-late',
      hostId: 'node-1',
      assignedProjectIds: ['proj-late'],
    });
    expect(claimed?.leaseExpiresAt).toBe(now + 10_000);

    // Explicit nowMs at exact expiry boundary is rejected
    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-late',
        projectId: 'proj-late',
        hostId: 'node-1',
        leaseId: claimed!.leaseId,
        epoch: claimed!.epoch,
        nowMs: now + 10_000,
        result: { late: true },
      }),
    ).rejects.toThrow(/Lease expired before completion/i);

    // Clock advancing past expiry is rejected with StaleLeaseEpochError
    now += 10_001;
    await expect(
      queue.commitLeaseResult({
        namespaceId: 'ns-late',
        projectId: 'proj-late',
        hostId: 'node-1',
        leaseId: claimed!.leaseId,
        epoch: claimed!.epoch,
        result: { late: true },
      }),
    ).rejects.toThrow(StaleLeaseEpochError);
  });

  // case: S-421.3
  it('blocks claimNextForHost when drainingAt is set on the host input', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    await queue.enqueue({
      namespaceId: 'ns-drain-at',
      projectId: 'proj-1',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    const blocked = await queue.claimNextForHost({
      namespaceId: 'ns-drain-at',
      hostId: 'node-draining',
      assignedProjectIds: ['proj-1'],
      drainingAt: Date.now(),
    });
    expect(blocked).toBeNull();

    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-drain-at',
      hostId: 'node-healthy',
      assignedProjectIds: ['proj-1'],
    });
    expect(claimed?.assignedHostId).toBe('node-healthy');
  });

  // case: S-421.3
  it('serializes mutateAndFenceProjects with concurrent claimNextForHost via resolveClaimContext', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });
    let assigned = new Set<string>(['proj-a']);

    await queue.enqueue({
      taskId: 'task-atomic-1',
      namespaceId: 'ns-atomic',
      projectId: 'proj-a',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    let releaseMutate!: () => void;
    const mutateGate = new Promise<void>((resolve) => {
      releaseMutate = resolve;
    });

    const mutatePromise = queue.mutateAndFenceProjects(
      'ns-atomic',
      'node-1',
      ['proj-a'],
      async () => {
        await mutateGate;
        assigned = new Set<string>();
        return { updated: true };
      },
    );

    const claimPromise = queue.claimNextForHost({
      namespaceId: 'ns-atomic',
      hostId: 'node-1',
      assignedProjectIds: [],
      resolveClaimContext: async () => ({
        assignedProjectIds: [...assigned],
        isDraining: false,
      }),
    });

    // Release mutation; concurrent claim MUST wait until mutation finishes and see empty assignment
    releaseMutate();
    const [mutateRes, claimed] = await Promise.all([mutatePromise, claimPromise]);

    expect(mutateRes.mutation).toEqual({ updated: true });
    expect(claimed).toBeNull();
    const task = await queue.getTask('task-atomic-1');
    expect(task?.status).toBe('queued');
  });

  // case: S-421.2
  it('fails revoked tasks during authorizeClaim, notifies completion waiters, and proceeds to next eligible task', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    const revoked = await queue.enqueue({
      taskId: 'task-revoked',
      namespaceId: 'ns-authz',
      projectId: 'proj-1',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { revoked: true },
    });
    const valid = await queue.enqueue({
      taskId: 'task-valid',
      namespaceId: 'ns-authz',
      projectId: 'proj-1',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: { revoked: false },
    });

    const waiter = queue.waitForTaskCompletion(revoked.taskId, { timeoutMs: 2_000 });
    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-authz',
      hostId: 'node-1',
      assignedProjectIds: ['proj-1'],
      authorizeClaim: async (task) => {
        const p = task.payload as { revoked?: boolean };
        if (p.revoked) {
          return { allow: false, reason: 'revoked_api_token' };
        }
        return { allow: true, payload: { ...p, revalidated: true } };
      },
    });

    const failedTask = await waiter;
    expect(failedTask.status).toBe('failed');
    expect(failedTask.result).toEqual({ ok: false, error: 'revoked_api_token' });
    expect(claimed?.taskId).toBe(valid.taskId);
    expect(claimed?.payload).toEqual({ revoked: false, revalidated: true });
  });

  // case: S-421.2
  it('renews active leases, rejects stale/expired/wrong-owner renewals, and resolves waitForTaskCompletion on commit', async () => {
    const docs = createInMemoryDocumentDatabase();
    let now = 5_000_000;
    const queue = new ExecutionLeaseQueue({
      docs,
      now: () => now,
      defaultLeaseDurationMs: 10_000,
    });

    const task = await queue.enqueue({
      taskId: 'task-renew',
      namespaceId: 'ns-renew',
      projectId: 'proj-1',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-renew',
      hostId: 'node-1',
      assignedProjectIds: ['proj-1'],
    });
    expect(claimed?.leaseExpiresAt).toBe(now + 10_000);

    // Ownership mismatch rejected
    await expect(
      queue.renewLease({
        leaseId: claimed!.leaseId,
        epoch: claimed!.epoch,
        namespaceId: 'ns-renew',
        projectId: 'proj-1',
        hostId: 'node-other',
      }),
    ).rejects.toThrow(LeaseOwnershipError);

    // Stale epoch rejected
    await expect(
      queue.renewLease({
        leaseId: claimed!.leaseId,
        epoch: claimed!.epoch - 1,
        namespaceId: 'ns-renew',
        projectId: 'proj-1',
        hostId: 'node-1',
      }),
    ).rejects.toThrow(StaleLeaseEpochError);

    // Advance clock before expiry and renew
    now += 8_000;
    const renewed = await queue.renewLease({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-renew',
      projectId: 'proj-1',
      hostId: 'node-1',
      durationMs: 20_000,
    });
    expect(renewed.leaseExpiresAt).toBe(now + 20_000);

    // Completion waiter resolves when lease commits
    const completionPromise = queue.waitForTaskCompletion(task.taskId, { timeoutMs: 2_000 });
    await queue.commitLeaseResult({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-renew',
      projectId: 'proj-1',
      hostId: 'node-1',
      result: { renewedOk: true },
    });
    const completed = await completionPromise;
    expect(completed.status).toBe('completed');
    expect(completed.result).toEqual({ renewedOk: true });
  });

  // case: S-421.3
  it('computes removedProjectIds inside the queue lock during concurrent updateAndFenceProjects', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });
    let hostAssignments = ['proj-a', 'proj-b'];

    await queue.enqueue({
      taskId: 'task-fence-a',
      namespaceId: 'ns-race',
      projectId: 'proj-a',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });
    await queue.enqueue({
      taskId: 'task-fence-b',
      namespaceId: 'ns-race',
      projectId: 'proj-b',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    const cA = await queue.claimNextForHost({
      namespaceId: 'ns-race',
      hostId: 'node-r',
      assignedProjectIds: hostAssignments,
    });
    const cB = await queue.claimNextForHost({
      namespaceId: 'ns-race',
      hostId: 'node-r',
      assignedProjectIds: hostAssignments,
    });
    expect(cA?.projectId).toBe('proj-a');
    expect(cB?.projectId).toBe('proj-b');

    // Concurrent updates: first removes proj-a, second removes proj-b
    await Promise.all([
      queue.updateAndFenceProjects('ns-race', 'node-r', async () => {
        const prev = new Set(hostAssignments);
        const next = hostAssignments.filter((id) => id !== 'proj-a');
        hostAssignments = next;
        const removed = [...prev].filter((id) => !next.includes(id));
        return { mutation: next, removedProjectIds: removed };
      }),
      queue.updateAndFenceProjects('ns-race', 'node-r', async () => {
        const prev = new Set(hostAssignments);
        const next = hostAssignments.filter((id) => id !== 'proj-b');
        hostAssignments = next;
        const removed = [...prev].filter((id) => !next.includes(id));
        return { mutation: next, removedProjectIds: removed };
      }),
    ]);

    expect((await queue.getTask('task-fence-a'))?.status).toBe('queued');
    expect((await queue.getTask('task-fence-b'))?.status).toBe('queued');
    expect((await queue.getTask('task-fence-a'))?.epoch).toBeGreaterThan(cA!.epoch);
    expect((await queue.getTask('task-fence-b'))?.epoch).toBeGreaterThan(cB!.epoch);
  });

  // case: S-422.2
  it('persists leasedAt and completedAt across document DB and preserves them on idempotent completion retry', async () => {
    const docs = createInMemoryDocumentDatabase();
    let now = 5_000_000;
    const queue = new ExecutionLeaseQueue({
      docs,
      now: () => now,
      defaultLeaseDurationMs: 60_000,
    });

    const task = await queue.enqueue({
      taskId: 'task-meter-1',
      namespaceId: 'ns-meter',
      projectId: 'proj-m',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    now += 1_000;
    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-meter',
      hostId: 'node-m',
      assignedProjectIds: ['proj-m'],
    });
    expect(claimed?.leasedAt).toBe(5_001_000);

    // Renewal updates updatedAt but must NOT lose leasedAt
    now += 15_000;
    await queue.renewLease({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-meter',
      projectId: 'proj-m',
      hostId: 'node-m',
    });

    now += 10_000; // 25s total runtime
    const completed1 = await queue.commitLeaseResult({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-meter',
      projectId: 'proj-m',
      hostId: 'node-m',
      result: { ok: true },
    });
    expect(completed1.leasedAt).toBe(5_001_000);
    expect(completed1.completedAt).toBe(5_026_000);

    // Idempotent retry after another 30s still returns original timestamps from DB
    now += 30_000;
    const reloadedQueue = new ExecutionLeaseQueue({ docs, now: () => now });
    const completed2 = await reloadedQueue.commitLeaseResult({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-meter',
      projectId: 'proj-m',
      hostId: 'node-m',
      result: { ok: true },
    });
    expect(completed2.taskId).toBe(task.taskId);
    expect(completed2.leasedAt).toBe(5_001_000);
    expect(completed2.completedAt).toBe(5_026_000);
    expect(completed2.completedAt! - completed2.leasedAt!).toBe(25_000);
  });

  // case: S-421.2
  it('leaves projectState and leaseHistory completely untouched when a transactional CAS claim loses the race', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    await queue.enqueue({
      taskId: 'task-cas-race',
      namespaceId: 'ns-cas',
      projectId: 'proj-cas',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn.js',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });

    const originalTx = docs.transaction.bind(docs);
    let simulatedRace = true;
    vi.spyOn(docs, 'transaction').mockImplementation(async (fn) => {
      return originalTx(async (tx) => {
        if (simulatedRace) {
          simulatedRace = false;
          // Simulate another replica winning the CAS claim right before our tx updates the task.
          await tx.updateOne<Record<string, unknown> & { id: string; createdAt: number; updatedAt: number }>(
            'execution_lease_tasks',
            { taskId: { $eq: 'task-cas-race' }, status: { $eq: 'queued' }, epoch: { $eq: 0 } },
            {
              $set: {
                status: 'leased',
                epoch: 9,
                leaseId: 'winner-lease',
                assignedHostId: 'replica-winner',
              },
            },
            { upsert: false },
          );
        }
        return fn(tx);
      });
    });

    const claimed = await queue.claimNextForHost({
      namespaceId: 'ns-cas',
      hostId: 'replica-loser',
      assignedProjectIds: ['proj-cas'],
    });
    expect(claimed).toBeNull();

    const projectStates = await docs.find<Record<string, unknown> & { id: string; createdAt: number; updatedAt: number }>('execution_lease_project_state', {
      namespaceId: { $eq: 'ns-cas' },
      projectId: { $eq: 'proj-cas' },
    });
    expect(projectStates).toHaveLength(0);

    const leaseHistory = await docs.find('execution_lease_history', {});
    expect(leaseHistory).toHaveLength(0);
  });

  // case: S-422.2
  it('persists cleanSource revision independently of dirty sticky commits and binds clean-ref tasks across restart (P1-9)', async () => {
    const docs = createInMemoryDocumentDatabase();
    const queue = new ExecutionLeaseQueue({ docs });

    await queue.setProjectCleanSource('ns-cs', 'proj-cs', {
      s3SnapshotKey: 'projects/proj-cs/rev_clean_v1.json',
      workspaceRevision: 'rev_clean_v1',
    });
    expect(await queue.getProjectCleanSource('ns-cs', 'proj-cs')).toEqual({
      s3SnapshotKey: 'projects/proj-cs/rev_clean_v1.json',
      workspaceRevision: 'rev_clean_v1',
    });

    // Sticky interactive session commits a dirty v2 snapshot
    await queue.enqueue({
      taskId: 'sticky-dirty',
      namespaceId: 'ns-cs',
      projectId: 'proj-cs',
      pluginId: '@kb-labs/agents',
      handlerRef: 'turn.js',
      workspaceMode: 'sticky',
      stickyInteractive: true,
    });
    const stickyClaim = await queue.claimNextForHost({
      namespaceId: 'ns-cs',
      hostId: 'node-a',
      assignedProjectIds: ['proj-cs'],
    });
    await queue.commitLeaseResult({
      namespaceId: 'ns-cs',
      projectId: 'proj-cs',
      hostId: 'node-a',
      leaseId: stickyClaim!.leaseId,
      epoch: stickyClaim!.epoch,
      s3SnapshotKey: 'projects/proj-cs/rev_dirty_v2.json',
      workspaceRevision: 'rev_dirty_v2',
      result: { ok: true },
    });

    // Clean-source baseline must remain rev_clean_v1 after restart
    const restarted = new ExecutionLeaseQueue({ docs });
    expect(await restarted.getProjectCleanSource('ns-cs', 'proj-cs')).toEqual({
      s3SnapshotKey: 'projects/proj-cs/rev_clean_v1.json',
      workspaceRevision: 'rev_clean_v1',
    });

    // Normal clean-ref task enqueued WITHOUT explicit sourceSnapshotKey receives rev_clean_v1
    const cleanTask = await restarted.enqueue({
      taskId: 'clean-cron',
      namespaceId: 'ns-cs',
      projectId: 'proj-cs',
      pluginId: '@kb-labs/workflows',
      handlerRef: 'cron.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });
    expect(cleanTask.s3SnapshotKey).toBe('projects/proj-cs/rev_clean_v1.json');
    expect(cleanTask.workspaceRevision).toBe('rev_clean_v1');

    const claimedClean = await restarted.claimNextForHost({
      namespaceId: 'ns-cs',
      hostId: 'node-b',
      assignedProjectIds: ['proj-cs'],
    });
    expect(claimedClean?.s3SnapshotKey).toBe('projects/proj-cs/rev_clean_v1.json');
    expect(claimedClean?.workspaceRevision).toBe('rev_clean_v1');
  });
});
