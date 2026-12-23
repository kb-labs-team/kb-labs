import { describe, expect, it, vi } from 'vitest';
import type { InitiatingPrincipalRef } from '@kb-labs/core-contracts';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { WorkflowEngine } from '@kb-labs/workflow-engine';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import type { JobBroker } from '../job-broker.js';
import { WorkflowHostService } from '../host/workflow-host-service.js';

describe('Wave R2 H10 — workflow replay authority preservation & ceiling intersection', () => {
  it('preserves narrow-PAT initiatingPrincipal and ceiling when replayed by Owner', async () => {
    const narrowPatPrincipal: InitiatingPrincipalRef = {
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      principalKind: 'pat',
      principalId: 'pat-narrow-1',
      credentialId: 'pat-narrow-1',
      initiatorUserId: 'usr-member',
      credentialConstraints: {
        allowedProjectIds: ['proj-a'],
        allowedPermissions: ['workflows:read', 'plugin:@acme/release-pro:inspect'],
      },
      submittedExecutionCeiling: ['workflows:read', 'plugin:@acme/release-pro:inspect'],
    };

    const ownerPrincipal: InitiatingPrincipalRef = {
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      principalKind: 'human',
      principalId: 'usr-owner',
      credentialId: 'fam-owner',
      initiatorUserId: 'usr-owner',
      submittedExecutionCeiling: ['*'],
    };

    const sourceRun = {
      id: 'run-source-1',
      workflowId: 'wf-deploy',
      status: 'failed',
      createdAt: new Date().toISOString(),
      metadata: {
        workflowId: 'wf-deploy',
        initiatingPrincipal: narrowPatPrincipal,
      },
      jobs: [
        {
          jobName: 'job-1',
          status: 'failed',
          steps: [{ id: 'step-1', status: 'failed' }],
        },
      ],
    } as unknown as WorkflowRun;

    const updatedMetadata: Array<Record<string, unknown>> = [];
    const engine = {
      getRun: vi.fn(async () => sourceRun),
      getAllRuns: vi.fn(async () => [sourceRun]),
      replayRun: vi.fn(async (_id: string, opts?: { metadataOverrides?: Record<string, unknown> }) => {
        if (opts?.metadataOverrides) {
          updatedMetadata.push(opts.metadataOverrides);
        }
        return { id: 'run-replay-1', status: 'queued', metadata: opts?.metadataOverrides };
      }),
      runFromSpec: vi.fn(async (_spec: unknown, opts: { metadata?: Record<string, unknown> }) => {
        if (opts.metadata) {
          updatedMetadata.push(opts.metadata);
        }
        return { id: 'run-rerun-1', status: 'queued' };
      }),
    } as unknown as WorkflowEngine;

    const workflowService = {
      get: vi.fn(async () => ({ input: { name: 'wf-deploy', jobs: {} } })),
    };

    const hostService = new WorkflowHostService({
      engine,
      jobBroker: {} as JobBroker,
      logger: new NoOpLogger(),
      workflowService: workflowService as unknown as ConstructorParameters<typeof WorkflowHostService>[0]['workflowService'],
    });

    // 1. Restart run replayed by Owner preserves narrow PAT identity & ceiling via replayRun metadataOverrides
    await hostService.restartRun('run-source-1', { fromStepId: 'step-1' }, undefined, ownerPrincipal);
    expect(updatedMetadata[0]?.initiatingPrincipal).toEqual(narrowPatPrincipal);

    // 2. Failed-only rerun replayed by Owner preserves narrow PAT identity & ceiling via replayRun metadataOverrides
    await hostService.rerunWorkflow('run-source-1', { failedOnly: true }, undefined, ownerPrincipal);
    expect(updatedMetadata[1]?.initiatingPrincipal).toEqual(narrowPatPrincipal);

    // 3. Full rerun replayed by Owner preserves narrow PAT identity & ceiling
    await hostService.rerunWorkflow('run-source-1', {}, undefined, ownerPrincipal);
    expect(updatedMetadata[2]?.initiatingPrincipal).toEqual(narrowPatPrincipal);

    // 4. Replay by a narrower caller intersects ceilings while retaining source identity
    const evenNarrowerCaller: InitiatingPrincipalRef = {
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      principalKind: 'human',
      principalId: 'usr-other',
      credentialId: 'fam-other',
      initiatorUserId: 'usr-other',
      submittedExecutionCeiling: ['workflows:read'],
    };
    await hostService.restartRun('run-source-1', { fromStepId: 'step-1' }, undefined, evenNarrowerCaller);
    expect(updatedMetadata[3]?.initiatingPrincipal).toEqual({
      ...narrowPatPrincipal,
      submittedExecutionCeiling: ['workflows:read'],
    });

    // 5. Inverse case (R2-H5): broader original run replayed by narrower principal passes intersected metadataOverrides
    const broadSourceRun = {
      ...sourceRun,
      id: 'run-broad-1',
      metadata: {
        workflowId: 'wf-deploy',
        initiatingPrincipal: {
          ...ownerPrincipal,
          principalId: 'usr-admin',
          initiatorUserId: 'usr-admin',
          submittedExecutionCeiling: ['workflows:read', 'workflows:run', 'plugin:@acme/release-pro:deploy'],
        },
      },
    } as unknown as WorkflowRun;
    (engine.getAllRuns as ReturnType<typeof vi.fn>).mockResolvedValue([broadSourceRun]);
    (engine.getRun as ReturnType<typeof vi.fn>).mockResolvedValue(broadSourceRun);
    await hostService.restartRun('run-broad-1', { fromStepId: 'step-1' }, undefined, evenNarrowerCaller);
    expect(updatedMetadata[4]?.initiatingPrincipal).toEqual({
      ...ownerPrincipal,
      principalId: 'usr-admin',
      initiatorUserId: 'usr-admin',
      submittedExecutionCeiling: ['workflows:read'],
    });
  });

  it('R3-H8: fails closed with KB_AUTH_FORBIDDEN when an authenticated caller replays a run missing initiatingPrincipal', async () => {
    const caller: InitiatingPrincipalRef = {
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      principalKind: 'human',
      principalId: 'usr-admin',
      credentialId: 'fam-admin',
      initiatorUserId: 'usr-admin',
      submittedExecutionCeiling: ['*'],
    };

    const runWithoutProvenance = {
      id: 'run-no-prov',
      workflowId: 'wf-deploy',
      status: 'failed',
      createdAt: new Date().toISOString(),
      metadata: {
        workflowId: 'wf-deploy',
      },
      jobs: [
        {
          jobName: 'job-1',
          status: 'failed',
          steps: [{ id: 'step-1', status: 'failed' }],
        },
      ],
    } as unknown as WorkflowRun;

    const engine = {
      getRun: vi.fn(async () => runWithoutProvenance),
      getAllRuns: vi.fn(async () => [runWithoutProvenance]),
      replayRun: vi.fn(async () => ({ id: 'run-replay-local', status: 'queued' })),
      runFromSpec: vi.fn(async () => ({ id: 'run-rerun-local', status: 'queued' })),
    } as unknown as WorkflowEngine;

    const workflowService = {
      get: vi.fn(async () => ({ input: { name: 'wf-deploy', jobs: {} } })),
    };

    const hostService = new WorkflowHostService({
      engine,
      jobBroker: {} as JobBroker,
      logger: new NoOpLogger(),
      workflowService: workflowService as unknown as ConstructorParameters<typeof WorkflowHostService>[0]['workflowService'],
    });

    await expect(
      hostService.restartRun('run-no-prov', { fromStepId: 'step-1' }, undefined, caller),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', httpStatus: 403 });

    await expect(
      hostService.rerunWorkflow('run-no-prov', { failedOnly: true }, undefined, caller),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', httpStatus: 403 });

    await expect(
      hostService.rerunWorkflow('run-no-prov', {}, undefined, caller),
    ).rejects.toMatchObject({ code: 'KB_AUTH_FORBIDDEN', httpStatus: 403 });

    expect(engine.replayRun).not.toHaveBeenCalled();
    expect(engine.runFromSpec).not.toHaveBeenCalled();

    // Unauthenticated/local replay (both source and replayer undefined) remains allowed.
    const localRes = await hostService.restartRun('run-no-prov', { fromStepId: 'step-1' });
    expect(localRes.runId).toBe('run-replay-local');
    expect(engine.replayRun).toHaveBeenCalledTimes(1);
  });
});
