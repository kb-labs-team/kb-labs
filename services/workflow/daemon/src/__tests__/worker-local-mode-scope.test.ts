import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import type { ILogger } from '@kb-labs/core-platform';
import { InMemoryEventBus, createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import type { StateStore, WorkflowEngine, WorkflowOperationResult } from '@kb-labs/workflow-engine';
import type { JobRun, StepRun, StepSpec, WorkflowRun } from '@kb-labs/workflow-contracts';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';
import { createWorkflowDaemonRbacDeps } from '../rbac-deps.js';

const mockRunnerExecute = vi.fn();

vi.mock('@kb-labs/workflow-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/workflow-runtime')>();
  return {
    ...actual,
    SandboxRunner: class {
      execute = mockRunnerExecute;
    },
  };
});

import { createWorkflowWorker } from '../worker.js';

async function runSingleStep(options: {
  tenantId?: string;
  activityTenantId?: string;
  securedRbac?: boolean;
}) {
  const runId = `run-scope-${Math.random().toString(36).slice(2, 8)}`;
  const jobId = `${runId}:job`;
  let rbac: ReturnType<typeof createWorkflowDaemonRbacDeps> | undefined;
  let metadata: Record<string, unknown> = {};
  if (options.securedRbac) {
    const rbacTenant = options.tenantId ?? 'tenant-ops';
    rbac = createWorkflowDaemonRbacDeps(createInMemoryDocumentDatabase(), new InMemoryEventBus(), {
      defaultTenantId: rbacTenant,
      localMode: false,
    });
    await rbac.policyRevisions.initializeForNewTenant(rbacTenant);
    await rbac.users.create({
      userId: 'usr-scope',
      tenantId: rbacTenant,
      email: 'scope@corp.test',
      status: 'active',
    });
    metadata = {
      initiatingPrincipal: {
        tenantId: rbacTenant,
        projectId: 'project-ops',
        principalKind: 'human',
        principalId: 'usr-scope',
        credentialId: 'user:usr-scope',
        initiatorUserId: 'usr-scope',
        authorityValidUntil: Date.now() + 60_000,
      },
    };
  }
  const run: Record<string, unknown> = {
    id: runId,
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    ...(options.activityTenantId ? { activityTenantId: options.activityTenantId } : {}),
    env: {},
    metadata,
    jobs: [{
      id: jobId,
      jobName: 'ops-fast-collect',
      status: 'queued' as JobRun['status'],
      attempt: 0,
      steps: [{
        id: 'step-1',
        name: 'step-1',
        status: 'queued' as StepRun['status'],
        spec: { name: 'step-1', uses: 'plugin:@kb-labs/ops/fast-collect', with: {} } as StepSpec,
      }],
    }],
  };

  const logger: ILogger = {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), error: vi.fn(),
    flush: vi.fn(async () => {}),
    child: () => logger,
  };

  mockRunnerExecute.mockResolvedValue({ status: 'success', outputs: {} });

  let settledResolve!: () => void;
  const settled = new Promise<void>((resolve) => { settledResolve = resolve; });
  let dequeued = false;

  const stateStore = {
    updateRunIfRetrying: vi.fn(async () => true),
    updateStep: vi.fn(async () => {}),
  } as unknown as Pick<StateStore, 'updateStep' | 'updateRunIfRetrying'>;

  const engine = {
    maxWorkflowDepth: 3,
    async parkAtActivityBoundary() { return false; },
    async nextJob() {
      if (dequeued) { return null; }
      dequeued = true;
      return {
        id: `${runId}:q`, runId, jobId, priority: 'normal' as const,
        enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'ops-fast-collect',
      };
    },
    async getRun(id: string): Promise<WorkflowRun | null> {
      return id === runId ? (run as unknown as WorkflowRun) : null;
    },
    async markJobStarted() {
      (run.jobs as Array<{ status: JobRun['status'] }>)[0]!.status = 'running';
    },
    async markJobCompleted(): Promise<WorkflowOperationResult> {
      settledResolve();
      return { ancillaryFailures: [] };
    },
    async markJobFailed(): Promise<WorkflowOperationResult> {
      settledResolve();
      return { ancillaryFailures: [] };
    },
    async markStepStarted() { return true; },
    async markStepCompleted() {},
    async markStepFailed() {},
    async publishLog() {},
    async trackLocalShellExecution() { return undefined; },
    async recordStepProcessIdentity() { return true; },
    getStateStore() { return stateStore; },
  } as unknown as WorkflowEngine;

  const secretProvider = {
    validate: vi.fn(),
    sourceFor: (name: string) => name,
    resolve: vi.fn(async () => ({})),
  };

  const worker = await createWorkflowWorker({
    engine,
    secretProvider,
    cliApi: { snapshot: () => ({ manifests: [] }) } as unknown as IEntityRegistry,
    logger,
    platform: {
      executionBackend: createWorkflowExecutionBackendFixture().backend,
      hasExecutionBackend: true,
      getAdapter: () => undefined,
    },
    workspaceRoot: process.cwd(),
    projectId: 'project-ops',
    concurrency: 1,
    ...(rbac ? { rbac } : {}),
  });

  const startPromise = worker.start();
  await settled;
  await worker.stop();
  await startPromise;

  const call = mockRunnerExecute.mock.calls.at(-1)?.[0] as { context: Record<string, unknown> } | undefined;
  return call?.context;
}

describe('workflow worker ExecutionScope mode and tenant propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // case: S-379.7
  it('passes mode=local and tenantId=local for cron jobs without tenant metadata in local mode', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');

    const context = await runSingleStep({});
    expect(context).toMatchObject({
      projectId: 'project-ops',
      mode: 'local',
      tenantId: 'local',
    });
  });

  // case: S-381.2
  it('keeps secured mode fail-closed without default tenant while propagating run.tenantId', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'workflow-secured-secret');
    vi.stubEnv('KB_SECURED_MODE', '');

    const withRunTenant = await runSingleStep({ tenantId: 'tenant-ops', securedRbac: true });
    expect(withRunTenant).toMatchObject({
      projectId: 'project-ops',
      mode: 'secured',
      tenantId: 'tenant-ops',
    });

    const withoutTenant = await runSingleStep({ securedRbac: true });
    expect(withoutTenant).toMatchObject({
      projectId: 'project-ops',
      mode: 'secured',
    });
    expect(withoutTenant?.tenantId).toBeUndefined();
  });

  // case: S-381.2
  it('treats explicit KB_DEPLOYMENT_MODE=local as local mode even when GATEWAY_INTERNAL_SECRET is present', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', 'local-forwarding-secret');
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', '');

    const context = await runSingleStep({});
    expect(context).toMatchObject({
      projectId: 'project-ops',
      mode: 'local',
      tenantId: 'local',
    });
  });

  // case: S-381.2
  it('keeps KB_TOPOLOGY=secured fail-closed even when secret is unset and KB_DEPLOYMENT_MODE=local', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', 'secured');

    const context = await runSingleStep({ securedRbac: true });
    expect(context).toMatchObject({
      projectId: 'project-ops',
      mode: 'secured',
    });
    expect(context?.tenantId).toBeUndefined();
  });
});
