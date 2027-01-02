import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { EnvSecretProvider, type WorkflowEngine } from '@kb-labs/workflow-engine';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';
import { registerApprovalsAPI } from '../api/approvals-api.js';
import { WorkflowHostService } from '../host/workflow-host-service.js';
import type { JobBroker } from '../job-broker.js';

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

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../..',
);
const INTERNAL_SECRET = 's385-workflow-secret';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAuthHeaders(overrides: {
  tenantId?: string;
  projectId?: string;
  permissions?: string[];
  source?: 'browser-session' | 'api-token';
}) {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      source: overrides.source ?? 'browser-session',
      userId: `user-${overrides.tenantId ?? 'tenant-a'}`,
      namespaceId: overrides.tenantId ?? 'tenant-a',
      ...(overrides.projectId ? { projectId: overrides.projectId } : {}),
      tier: 'pro',
      permissions: overrides.permissions ?? [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    },
    INTERNAL_SECRET,
  );
}

function makeRun(
  id: string,
  tenantId: string,
  projectId: string,
  withDirectProjectId = false,
): WorkflowRun {
  const nowIso = new Date().toISOString();
  const base = {
    id,
    name: 'approval-wf',
    version: '1.0.0',
    status: 'running',
    tenantId,
    activityTenantId: tenantId,
    createdAt: nowIso,
    queuedAt: nowIso,
    startedAt: nowIso,
    eventSequence: 1,
    trigger: { type: 'manual' },
    inputs: {},
    env: {},
    metadata: {
      workflowId: 'wf-approval',
      initiatingPrincipal: {
        tenantId,
        projectId,
        principalKind: 'human',
        principalId: `user-${tenantId}`,
        credentialId: `user:user-${tenantId}`,
        initiatorUserId: `user-${tenantId}`,
        submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
    },
    jobs: [
      {
        id: `${id}:job-1`,
        jobName: 'job-1',
        status: 'running',
        steps: [
          {
            id: 'step-1',
            name: 'approve',
            index: 0,
            status: 'waiting_approval',
            startedAt: nowIso,
            spec: { id: 'approve', name: 'approve', uses: 'builtin:approval', with: {} },
          },
        ],
      },
    ],
    ...(withDirectProjectId ? { projectId } : {}),
  };
  return base as unknown as WorkflowRun;
}

describe('S-385.4 workflow shell containment, release workflow quoting, and approvals RBAC', () => {
  const apps: FastifyInstance[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mockRunnerExecute.mockResolvedValue({ status: 'success', outputs: { ok: true } });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function executeShellStep(
    stepWith: Record<string, unknown>,
    payload: string,
  ): Promise<Record<string, unknown>> {
    const runId = `run-s385-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      inputs: { payload },
      metadata: {},
      trigger: { type: 'manual' },
      jobs: [{
        id: jobId,
        jobName: 'shell-job',
        status: 'queued',
        attempt: 0,
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: {
            uses: 'builtin:shell',
            with: stepWith,
          },
        }],
      }],
    };

    const completion = createDeferred<void>();
    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) { return id === runId ? run : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { run.jobs[0]!.status = 'success'; completion.resolve(); },
      async markJobFailed(_r: string, _j: string, error: Error) { completion.reject(error); },
      async markStepStarted() { return true; },
      async trackLocalShellExecution() { return { signal: new AbortController().signal, finish() {} }; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: vi.fn(() => ({ updateStep: vi.fn(async () => {}) })),
    };

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();
    await Promise.race([
      completion.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    expect(run.jobs[0]!.status).toBe('success');
    const call = mockRunnerExecute.mock.calls[0]?.[0] as {
      spec: { with: Record<string, unknown> };
    };
    return call.spec.with;
  }

  // case: S-385.4
  it('sanitizes builtin:shell with.script expressions into _WF_* env vars and deletes raw alias', async () => {
    const payload = '$(touch /tmp/should-not-exist) `echo PWNED`; echo PWNED';
    const resultWith = await executeShellStep(
      { script: 'echo "${{ inputs.payload }}"' },
      payload,
    );

    expect(typeof resultWith.command).toBe('string');
    expect(resultWith.command).toContain('${_WF_');
    expect(resultWith.command).not.toContain('${{');
    expect(resultWith.command).not.toContain(payload);
    expect(resultWith.script).toBeUndefined();
    expect(resultWith.run).toBeUndefined();
    expect('script' in resultWith).toBe(false);
    expect('run' in resultWith).toBe(false);

    const envVars = resultWith.env as Record<string, string>;
    expect(envVars['_WF_inputs_payload']).toBe(payload);
  });

  // case: S-385.4
  it('sanitizes builtin:shell with.run expressions into _WF_* env vars and deletes raw alias', async () => {
    const payload = '; echo PWNED $(id) `uname`';
    const resultWith = await executeShellStep(
      { run: 'printf "%s\\n" "${{ inputs.payload }}"' },
      payload,
    );

    expect(typeof resultWith.command).toBe('string');
    expect(resultWith.command).toContain('${_WF_');
    expect(resultWith.command).not.toContain('${{');
    expect(resultWith.command).not.toContain(payload);
    expect('run' in resultWith).toBe(false);
    expect('script' in resultWith).toBe(false);

    const envVars = resultWith.env as Record<string, string>;
    expect(envVars['_WF_inputs_payload']).toBe(payload);
  });

  // case: S-385.4
  it('keeps command precedence and strips stale run/script aliases on builtin:shell', async () => {
    const payload = '$(echo PWNED)';
    const resultWith = await executeShellStep(
      {
        command: 'echo "safe ${{ inputs.payload }}"',
        run: 'echo "raw-run ${{ inputs.payload }}"',
        script: 'echo "raw-script ${{ inputs.payload }}"',
      },
      payload,
    );

    expect(resultWith.command).toBe('echo "safe ${_WF_inputs_payload}"');
    expect('run' in resultWith).toBe(false);
    expect('script' in resultWith).toBe(false);
    expect((resultWith.env as Record<string, string>)['_WF_inputs_payload']).toBe(payload);
  });

  // case: S-385.4
  it('falls back to with.run when with.command is null and strips aliases', async () => {
    const payload = '$(echo PWNED)';
    const resultWith = await executeShellStep(
      {
        command: null,
        run: 'echo "${{ inputs.payload }}"',
        script: 'echo "ignored"',
      },
      payload,
    );

    expect(resultWith.command).toBe('echo "${_WF_inputs_payload}"');
    expect('run' in resultWith).toBe(false);
    expect('script' in resultWith).toBe(false);
    expect((resultWith.env as Record<string, string>)['_WF_inputs_payload']).toBe(payload);
  });

  // case: S-385.4
  it('does not fall back to with.run when with.command is non-null non-string and strips aliases', async () => {
    const payload = '$(echo PWNED)';
    const resultWith = await executeShellStep(
      {
        command: 123,
        run: 'echo "${{ inputs.payload }}"',
        script: 'echo "ignored ${{ inputs.payload }}"',
      },
      payload,
    );

    expect(resultWith.command).toBe(123);
    expect('run' in resultWith).toBe(false);
    expect('script' in resultWith).toBe(false);
  });

  // case: S-385.4
  it('quotes all ${{ inputs.* }} CLI operands in .kb/workflows/release-prepare.yml run steps', async () => {
    const filePath = path.join(REPO_ROOT, '.kb/workflows/release-prepare.yml');
    const raw = await readFile(filePath, 'utf8');
    const doc = parseYaml(raw) as {
      jobs: Record<string, { steps: Array<{ name: string; run?: string }> }>;
    };

    const unquoted: string[] = [];
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      for (const step of job.steps) {
        if (typeof step.run !== 'string') {
          continue;
        }
        const pattern = /\$\{\{\s*inputs\.[^}]+\}\}/g;
        for (const match of step.run.matchAll(pattern)) {
          const idx = match.index ?? 0;
          const expr = match[0];
          const before = step.run.slice(0, idx);
          const after = step.run.slice(idx + expr.length);
          const inSingleQuotes =
            (before.match(/'/g)?.length ?? 0) % 2 === 1 && after.includes("'");
          const inDoubleQuotes =
            (before.match(/(?<!\\)"/g)?.length ?? 0) % 2 === 1 && after.includes('"');
          if (!inSingleQuotes && !inDoubleQuotes) {
            unquoted.push(`${jobName} / ${step.name}: ${expr}`);
          }
        }
      }
    }

    expect(unquoted).toEqual([]);
  });

  function setupApprovalsApp(options: {
    projectId?: string;
    runs: WorkflowRun[];
  }) {
    const app = Fastify({ logger: false });
    apps.push(app);
    const engine = {
      getRun: vi.fn(async (id: string) => options.runs.find((r) => r.id === id) ?? null),
      getAllRuns: vi.fn(async () => options.runs),
      answerActivityApproval: vi.fn(async () => false),
      resolveApproval: vi.fn(async () => undefined),
    } as unknown as WorkflowEngine;
    const jobBroker = {} as unknown as JobBroker;
    const logger = mockLogger();
    const observability = {
      observeOperation: (_name: string, fn: () => unknown) => fn(),
    };
    const hostService = new WorkflowHostService({ engine, jobBroker, logger });
    registerApprovalsAPI({
      server: app,
      hostService,
      engine,
      logger,
      observability: observability as never,
      projectId: options.projectId,
    });
    return { app, engine };
  }

  // case: S-385.4
  it('enforces workflows:read/write and projectId scoping on approvals routes while preserving 404 on cross-tenant runs', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const runA = makeRun('run-tenant-a-proj-a', 'tenant-a', 'project-a');
    const runB = makeRun('run-tenant-b-proj-b', 'tenant-b', 'project-b');
    const runDirectProject = makeRun('run-tenant-a-direct-proj-a', 'tenant-a', 'project-a', true);

    const { app: unscopedApp, engine: unscopedEngine } = setupApprovalsApp({
      runs: [runA, runB, runDirectProject],
    });

    // Missing workflows:read on GET -> 403
    const getNoPerm = await unscopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-tenant-a-proj-a/approvals',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-a', permissions: [] }),
    });
    expect(getNoPerm.statusCode).toBe(403);

    // Missing workflows:write on POST (read-only caller) -> 403
    const postReadOnly = await unscopedApp.inject({
      method: 'POST',
      url: '/api/v1/runs/run-tenant-a-proj-a/approvals/resolve',
      headers: makeAuthHeaders({
        tenantId: 'tenant-a',
        projectId: 'project-a',
        permissions: [PERMISSIONS.WORKFLOWS_READ],
      }),
      payload: { jobId: 'run-tenant-a-proj-a:job-1', stepId: 'step-1', action: 'approve' },
    });
    expect(postReadOnly.statusCode).toBe(403);
    expect(unscopedEngine.resolveApproval).not.toHaveBeenCalled();

    // Cross-project caller (project-b) targeting project-a run -> 403 (both metadata & direct projectId)
    for (const targetRunId of ['run-tenant-a-proj-a', 'run-tenant-a-direct-proj-a']) {
      const getCrossProj = await unscopedApp.inject({
        method: 'GET',
        url: `/api/v1/runs/${targetRunId}/approvals`,
        headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
      });
      expect(getCrossProj.statusCode, `GET ${targetRunId}`).toBe(403);

      const postCrossProj = await unscopedApp.inject({
        method: 'POST',
        url: `/api/v1/runs/${targetRunId}/approvals/resolve`,
        headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
        payload: { jobId: `${targetRunId}:job-1`, stepId: 'step-1', action: 'approve' },
      });
      expect(postCrossProj.statusCode, `POST ${targetRunId}`).toBe(403);
    }
    expect(unscopedEngine.resolveApproval).not.toHaveBeenCalled();

    // Cross-tenant run ID still returns 404 (S-381.2)
    const getCrossTenant = await unscopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-tenant-b-proj-b/approvals',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-a' }),
    });
    expect(getCrossTenant.statusCode).toBe(404);

    const postCrossTenant = await unscopedApp.inject({
      method: 'POST',
      url: '/api/v1/runs/run-tenant-b-proj-b/approvals/resolve',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-a' }),
      payload: { jobId: 'run-tenant-b-proj-b:job-1', stepId: 'step-1', action: 'approve' },
    });
    expect(postCrossTenant.statusCode).toBe(404);
    expect(unscopedEngine.resolveApproval).not.toHaveBeenCalled();

    // Authorized caller succeeds on GET and POST
    const getOk = await unscopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-tenant-a-proj-a/approvals',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-a' }),
    });
    expect(getOk.statusCode).toBe(200);

    const postOk = await unscopedApp.inject({
      method: 'POST',
      url: '/api/v1/runs/run-tenant-a-proj-a/approvals/resolve',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-a' }),
      payload: { jobId: 'run-tenant-a-proj-a:job-1', stepId: 'step-1', action: 'approve' },
    });
    expect(postOk.statusCode).toBe(200);
    expect(unscopedEngine.resolveApproval).toHaveBeenCalledOnce();
  });

  // case: S-385.4
  it('enforces options.projectId on approvals routes and keeps local/service callers working', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const runA = makeRun('run-opt-proj-a', 'tenant-a', 'project-a');
    const { app: scopedApp } = setupApprovalsApp({
      projectId: 'project-a',
      runs: [runA],
    });

    const getWrongProject = await scopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-opt-proj-a/approvals',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
    });
    expect(getWrongProject.statusCode).toBe(403);

    const postWrongProject = await scopedApp.inject({
      method: 'POST',
      url: '/api/v1/runs/run-opt-proj-a/approvals/resolve',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
      payload: { jobId: 'run-opt-proj-a:job-1', stepId: 'step-1', action: 'approve' },
    });
    expect(postWrongProject.statusCode).toBe(403);

    // Non-secured mode with GATEWAY_INTERNAL_SECRET allows internal { kind: 'service' }
    vi.stubEnv('KB_SECURED_MODE', 'false');
    vi.stubEnv('KB_TOPOLOGY', '');
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    const serviceHeaders = forwardedIdentityHeaders(undefined, INTERNAL_SECRET);
    const getService = await scopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-opt-proj-a/approvals',
      headers: serviceHeaders,
    });
    expect(getService.statusCode).toBe(200);

    // Local mode without secret succeeds
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    const getLocal = await scopedApp.inject({
      method: 'GET',
      url: '/api/v1/runs/run-opt-proj-a/approvals',
    });
    expect(getLocal.statusCode).toBe(200);
  });

  // case: S-385.4
  it('fails closed with 403 on shared daemon when project-scoped caller targets a run without projectId', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', INTERNAL_SECRET);
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const nowIso = new Date().toISOString();
    const automationRun = {
      id: 'run-automation-no-project',
      name: 'automation-wf',
      version: '1.0.0',
      status: 'running',
      tenantId: 'tenant-a',
      activityTenantId: 'tenant-a',
      createdAt: nowIso,
      queuedAt: nowIso,
      startedAt: nowIso,
      eventSequence: 1,
      trigger: { type: 'cron' },
      inputs: {},
      env: {},
      metadata: {
        workflowId: 'wf-automation',
        executionAuthority: {
          kind: 'automation',
          grantId: 'grant-1',
          automationId: 'auto-1',
          trigger: 'cron',
        },
      },
      jobs: [
        {
          id: 'run-automation-no-project:job-1',
          jobName: 'job-1',
          status: 'running',
          steps: [
            {
              id: 'step-1',
              name: 'approve',
              index: 0,
              status: 'waiting_approval',
              startedAt: nowIso,
              spec: { id: 'approve', name: 'approve', uses: 'builtin:approval', with: {} },
            },
          ],
        },
      ],
    } as unknown as WorkflowRun;

    const { app, engine } = setupApprovalsApp({ runs: [automationRun] });

    const getRes = await app.inject({
      method: 'GET',
      url: '/api/v1/runs/run-automation-no-project/approvals',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
    });
    expect(getRes.statusCode).toBe(403);
    expect(getRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });

    const postRes = await app.inject({
      method: 'POST',
      url: '/api/v1/runs/run-automation-no-project/approvals/resolve',
      headers: makeAuthHeaders({ tenantId: 'tenant-a', projectId: 'project-b' }),
      payload: { jobId: 'run-automation-no-project:job-1', stepId: 'step-1', action: 'approve' },
    });
    expect(postRes.statusCode).toBe(403);
    expect(postRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(engine.resolveApproval).not.toHaveBeenCalled();
  });
});
