import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
  createInMemoryDocumentDatabase,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import {
  WorkflowEngine,
  WorkflowService,
  createDefaultSecretProvider,
} from '@kb-labs/workflow-engine';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';
import { createWorkflowDaemonRbacDeps } from '../rbac-deps.js';
import { createWorkflowWorker, type WorkflowWorker } from '../worker.js';

const PROJECT_ID = 'proj-fsv04';
const TENANT_ID = 'tenant-fsv04';

function createStubRegistry(): IEntityRegistry {
  return {
    snapshot: () => ({ manifests: [] }),
  } as unknown as IEntityRegistry;
}

async function waitForTerminalRun(engine: WorkflowEngine, runId: string): Promise<WorkflowRun> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const current = await engine.getRun(runId);
    if (current && ['success', 'failed', 'cancelled', 'skipped', 'dlq'].includes(current.status)) {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach terminal state`);
}

describe('F-SV-04: builtin:shell authority continuity & secured-mode fail-closed', () => {
  let workspaceRoot: string;
  let engine: WorkflowEngine;
  let worker: WorkflowWorker | undefined;

  beforeEach(async () => {
    vi.stubEnv('KB_SECURED_MODE', 'true');
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', ['fsv04', 'internal', 'fixture'].join('-'));

    workspaceRoot = await mkdtemp(join(tmpdir(), 'kb-wf-fsv04-'));
    const docs = createInMemoryDocumentDatabase();
    engine = new WorkflowEngine({
      projectId: PROJECT_ID,
      workspaceRoot,
      cache: new InMemoryCache(),
      storage: new InMemoryStorage(),
      documentDatabase: docs,
      events: new InMemoryEventBus(),
      logger: new NoOpLogger(),
      secretProvider: createDefaultSecretProvider(),
    });
  });

  afterEach(async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }
    await engine.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('fails closed for builtin:shell and run steps in secured mode when RBAC/documentDatabase is unavailable', async () => {
    const fixture = createWorkflowExecutionBackendFixture();
    const cliApi = createStubRegistry();
    const workflowService = new WorkflowService({
      cliApi,
      platform: { getAdapter: () => undefined } as never,
      workspaceRoot,
    });

    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend: fixture.backend,
        hasExecutionBackend: true,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
    });
    void worker.start();

    const builtinShellRun = await engine.runFromInline(
      {
        name: 'Secured Shell No DB',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'local',
            steps: [
              {
                id: 'sh-1',
                name: 'Shell',
                uses: 'builtin:shell',
                with: { command: 'echo should-not-run' },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: 'manual' },
      },
    );
    const finishedBuiltin = await waitForTerminalRun(engine, builtinShellRun.id);
    expect(finishedBuiltin.status).toBe('failed');
    expect(finishedBuiltin.jobs[0]?.steps[0]?.error?.code).toBe('KB_AUTH_FORBIDDEN');
    expect(fixture.execute).not.toHaveBeenCalled();

    const runStepWorkflow = await engine.runFromInline(
      {
        name: 'Secured Run Keyword No DB',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'local',
            steps: [
              {
                id: 'sh-2',
                name: 'Run',
                run: 'echo should-not-run',
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: 'manual' },
      },
    );
    const finishedRunKeyword = await waitForTerminalRun(engine, runStepWorkflow.id);
    expect(finishedRunKeyword.status).toBe('failed');
    expect(finishedRunKeyword.jobs[0]?.steps[0]?.error?.code).toBe('KB_AUTH_FORBIDDEN');
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('denies builtin:shell in secured mode when provenance is unverified even when RBAC store is configured', async () => {
    const fixture = createWorkflowExecutionBackendFixture();
    const docs = createInMemoryDocumentDatabase();
    const rbac = createWorkflowDaemonRbacDeps(docs, new InMemoryEventBus(), {
      defaultTenantId: TENANT_ID,
      localMode: false,
    });
    const cliApi = createStubRegistry();
    const workflowService = new WorkflowService({
      cliApi,
      platform: { getAdapter: () => undefined } as never,
      workspaceRoot,
    });

    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend: fixture.backend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
    });
    void worker.start();

    const manualNoPrincipal = await engine.runFromInline(
      {
        name: 'Manual Unverified Shell',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'sandbox',
            target: { environmentId: 'env-sandbox' },
            steps: [
              {
                id: 'sh-unverified',
                name: 'Shell',
                uses: 'builtin:shell',
                with: { command: 'echo blocked' },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: 'manual' },
      },
    );
    const finished = await waitForTerminalRun(engine, manualNoPrincipal.id);
    expect(finished.status).toBe('failed');
    expect(finished.jobs[0]?.steps[0]?.error?.code).toBe('KB_AUTH_FORBIDDEN');
    expect(finished.jobs[0]?.steps[0]?.error?.message).toContain('shell step denied');
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it('denies automation builtin:shell in secured mode when AutomationGrant is missing', async () => {
    const fixture = createWorkflowExecutionBackendFixture();
    const docs = createInMemoryDocumentDatabase();
    const rbac = createWorkflowDaemonRbacDeps(docs, new InMemoryEventBus(), {
      defaultTenantId: TENANT_ID,
      localMode: false,
    });
    const cliApi = createStubRegistry();
    const workflowService = new WorkflowService({
      cliApi,
      platform: { getAdapter: () => undefined } as never,
      workspaceRoot,
    });

    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend: fixture.backend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
    });
    void worker.start();

    const automationNoGrant = await engine.runFromInline(
      {
        name: 'Automation Missing Grant Shell',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'sandbox',
            target: { environmentId: 'env-sandbox' },
            steps: [
              {
                id: 'sh-auto',
                name: 'Shell',
                uses: 'builtin:shell',
                with: { command: 'pnpm test' },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: 'event' },
        metadata: {
          executionAuthority: {
            kind: 'automation',
            grantId: 'grant-nonexistent',
            automationId: 'auto-missing',
            trigger: 'event',
          },
        },
      },
    );
    const finished = await waitForTerminalRun(engine, automationNoGrant.id);
    expect(finished.status).toBe('failed');
    expect(finished.jobs[0]?.steps[0]?.error?.code).toBe('KB_AUTH_FORBIDDEN');
    expect(fixture.execute).not.toHaveBeenCalled();
  });
});
