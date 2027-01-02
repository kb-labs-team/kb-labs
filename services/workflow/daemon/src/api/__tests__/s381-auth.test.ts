import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS, type InitiatingPrincipalRef } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import { registerApprovalsAPI } from '../approvals-api.js';
import { registerJobsAPI } from '../jobs-api.js';
import { registerWorkflowsAPI } from '../workflows-api.js';
import { createWorkflowDaemonRbacDeps, type WorkflowDaemonRbacDeps } from '../../rbac-deps.js';

const internalSecret = 'workflow-s381-secret';
const browserIdentity = forwardedIdentityHeaders({
  type: 'user',
  userId: 'user-1',
  source: 'browser-session',
  namespaceId: 'ns-real',
  tier: 'pro',
  permissions: ['workflows:read', 'workflows:write'],
}, internalSecret);
const apiTokenIdentity = forwardedIdentityHeaders({
  type: 'user',
  userId: 'user-1',
  source: 'api-token',
  namespaceId: 'ns-real',
  tier: 'pro',
  permissions: [],
}, internalSecret);
const localStudioIdentity = forwardedIdentityHeaders({
  type: 'user',
  userId: 'user-1',
  source: 'local-studio',
  namespaceId: 'ns-real',
  tier: 'pro',
  permissions: [],
}, internalSecret);
const sourcelessIdentity = forwardedIdentityHeaders({
  type: 'user',
  userId: 'user-1',
  namespaceId: 'ns-real',
  tier: 'pro',
  permissions: [],
}, internalSecret);
const serviceOnlyHeaders = forwardedIdentityHeaders(undefined, internalSecret);

function makeRun(
  stepOverrides: Record<string, unknown> = {},
  metadata?: Record<string, unknown>,
) {
  return {
    id: 'r1',
    status: 'running',
    eventSequence: 0,
    ...(metadata ? { metadata } : {}),
    jobs: [{
      id: 'j1',
      steps: [{
        id: 's1',
        name: 'approve',
        status: 'waiting_approval',
        startedAt: '2026-01-01T00:00:00.000Z',
        spec: { id: 'approve', with: {} },
        ...stepOverrides,
      }],
    }],
  };
}

function makeDeps(
  stepOverrides: Record<string, unknown> = {},
  metadata?: Record<string, unknown>,
) {
  const run = makeRun(stepOverrides, metadata);
  const hostService = {
    submitJob: vi.fn(async () => ({ jobId: 'job-1' })),
    getJob: vi.fn(async () => ({ id: 'job-1', status: 'running' })),
    cancelJob: vi.fn(async () => ({ cancelled: true })),
    listJobs: vi.fn(async () => ({ jobs: [] })),
    getJobSteps: vi.fn(async () => []),
    getJobLogs: vi.fn(async () => []),
    listWorkflows: vi.fn(async () => ({ workflows: [] })),
    getWorkflow: vi.fn(async () => null),
    listWorkflowRuns: vi.fn(async () => ({ runs: [], total: 0 })),
    runWorkflow: vi.fn(async () => ({ runId: 'r1', status: 'queued' })),
    cancelRun: vi.fn(async () => undefined),
    rerunWorkflow: vi.fn(async () => ({ runId: 'r2', status: 'queued' })),
    restartRun: vi.fn(async () => ({ runId: 'r3', status: 'queued' })),
    listRuns: vi.fn(async () => ({ runs: [], total: 0 })),
    getRun: vi.fn(async () => run),
    getRunLogs: vi.fn(async () => []),
    resolveRunId: vi.fn(async () => 'r1'),
  };
  const engine = {
    getRun: vi.fn(async () => run),
    subscribeToRunEvents: vi.fn(() => () => {}),
    answerActivityApproval: vi.fn(async () => false),
    resolveApproval: vi.fn(async () => undefined),
  };
  const observability = {
    observeOperation: vi.fn((_name: string, fn: () => unknown) => fn()),
  };
  return { hostService, engine, observability, logger: mockLogger() };
}

describe('Workflow daemon API auth guards (S-381.2)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  function setup(
    options: {
      projectId?: string;
      stepOverrides?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      rbac?: WorkflowDaemonRbacDeps;
    } = {},
  ) {
    const app = Fastify({ logger: false });
    apps.push(app);
    const deps = makeDeps(options.stepOverrides, options.metadata);
    registerJobsAPI({
      server: app,
      hostService: deps.hostService as unknown as Parameters<typeof registerJobsAPI>[0]['hostService'],
      logger: deps.logger,
      observability: deps.observability as unknown as Parameters<typeof registerJobsAPI>[0]['observability'],
    });
    registerWorkflowsAPI({
      server: app,
      hostService: deps.hostService as unknown as Parameters<typeof registerWorkflowsAPI>[0]['hostService'],
      engine: deps.engine as unknown as Parameters<typeof registerWorkflowsAPI>[0]['engine'],
      logger: deps.logger,
      observability: deps.observability as unknown as Parameters<typeof registerWorkflowsAPI>[0]['observability'],
    });
    registerApprovalsAPI({
      server: app,
      hostService: deps.hostService as unknown as Parameters<typeof registerApprovalsAPI>[0]['hostService'],
      engine: deps.engine as unknown as Parameters<typeof registerApprovalsAPI>[0]['engine'],
      logger: deps.logger,
      observability: deps.observability as unknown as Parameters<typeof registerApprovalsAPI>[0]['observability'],
      projectId: options.projectId,
      rbac: options.rbac,
    });
    return { app, ...deps };
  }

  // case: S-381.2
  it('rejects unauthenticated and service-only requests when GATEWAY_INTERNAL_SECRET is set', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const { app, hostService, engine } = setup();

    const guardedRoutes = [
      { method: 'GET' as const, url: '/api/v1/runs/r1/approvals' },
      { method: 'POST' as const, url: '/api/v1/runs/r1/approvals/resolve', payload: { jobId: 'j1', stepId: 's1', action: 'approve' } },
      { method: 'POST' as const, url: '/api/v1/workflows/reload' },
      { method: 'POST' as const, url: '/api/v1/workflows/refresh' },
      { method: 'POST' as const, url: '/api/v1/runs/r1/cancel' },
      { method: 'POST' as const, url: '/api/v1/runs/r1/rerun', payload: {} },
      { method: 'POST' as const, url: '/api/v1/runs/r1/restart', payload: {} },
      { method: 'GET' as const, url: '/api/v1/runs' },
      { method: 'GET' as const, url: '/api/v1/runs/r1' },
      { method: 'GET' as const, url: '/api/v1/runs/r1/logs' },
      { method: 'GET' as const, url: '/api/v1/runs/r1/events' },
      { method: 'POST' as const, url: '/api/v1/jobs', payload: {} },
      { method: 'GET' as const, url: '/api/v1/jobs' },
      { method: 'GET' as const, url: '/api/v1/jobs/job-1' },
      { method: 'POST' as const, url: '/api/v1/jobs/job-1/cancel' },
      { method: 'GET' as const, url: '/api/v1/jobs/job-1/steps' },
      { method: 'GET' as const, url: '/api/v1/jobs/job-1/logs' },
    ];

    for (const route of guardedRoutes) {
      const anon = await app.inject({ method: route.method, url: route.url, payload: route.payload });
      expect(anon.statusCode, `${route.method} ${route.url} anon`).toBe(401);
      expect(anon.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });

      const svc = await app.inject({ method: route.method, url: route.url, headers: serviceOnlyHeaders, payload: route.payload });
      expect(svc.statusCode, `${route.method} ${route.url} service-only`).toBe(401);
      expect(svc.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    }

    expect(hostService.getRun).not.toHaveBeenCalled();
    expect(hostService.listJobs).not.toHaveBeenCalled();
    expect(engine.subscribeToRunEvents).not.toHaveBeenCalled();
    expect(engine.resolveApproval).not.toHaveBeenCalled();
  });

  // case: S-381.2
  it('never falls through to legacy resolveApproval for activity-backed or project-scoped approvals', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const activitySetup = setup({ projectId: 'proj-1', stepOverrides: { approvalInteractionId: 'int-1' } });

    const activityRes = await activitySetup.app.inject({
      method: 'POST',
      url: '/api/v1/runs/r1/approvals/resolve',
      headers: browserIdentity,
      payload: { jobId: 'j1', stepId: 's1', action: 'approve' },
    });
    expect(activityRes.statusCode).toBe(403);
    expect(activityRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(activitySetup.engine.resolveApproval).not.toHaveBeenCalled();

    const projectSetup = setup({ projectId: 'proj-1' });
    const projectRes = await projectSetup.app.inject({
      method: 'POST',
      url: '/api/v1/runs/r1/approvals/resolve',
      headers: browserIdentity,
      payload: { jobId: 'j1', stepId: 's1', action: 'approve' },
    });
    expect(projectRes.statusCode).toBe(403);
    expect(projectRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(projectSetup.engine.resolveApproval).not.toHaveBeenCalled();

    const noProjectActivity = setup({ stepOverrides: { approvalInteractionId: 'int-2' } });
    const noProjectRes = await noProjectActivity.app.inject({
      method: 'POST',
      url: '/api/v1/runs/r1/approvals/resolve',
      headers: browserIdentity,
      payload: { jobId: 'j1', stepId: 's1', action: 'approve' },
    });
    expect(noProjectRes.statusCode).toBe(403);
    expect(noProjectRes.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    expect(noProjectActivity.engine.resolveApproval).not.toHaveBeenCalled();
  });

  // case: S-381.2
  it('requires browser-session identity for legacy non-activity approval resolution when secret is set', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const rbac = createWorkflowDaemonRbacDeps(createInMemoryDocumentDatabase(), undefined, {
      defaultTenantId: 'ns-real',
    });
    await rbac.policyRevisions.initializeForNewTenant('ns-real');
    await rbac.roles.ensureBuiltInRoles('ns-real');
    await rbac.users.create({
      userId: 'user-1',
      tenantId: 'ns-real',
      email: 'user1@example.com',
      status: 'active',
      isOwner: true,
    });
    const initiatingPrincipal: InitiatingPrincipalRef & { authorityValidUntil: number } = {
      tenantId: 'ns-real',
      projectId: 'p1',
      principalKind: 'human',
      principalId: 'user-1',
      credentialId: 'user:user-1',
      initiatorUserId: 'user-1',
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      authorityValidUntil: Date.now() + 60 * 60 * 1000,
    };
    const { app, engine } = setup({
      rbac,
      metadata: { initiatingPrincipal },
    });

    for (const [label, headers] of [
      ['api-token', apiTokenIdentity],
      ['local-studio', localStudioIdentity],
      ['missing source', sourcelessIdentity],
    ] as const) {
      const denied = await app.inject({
        method: 'POST',
        url: '/api/v1/runs/r1/approvals/resolve',
        headers,
        payload: { jobId: 'j1', stepId: 's1', action: 'approve' },
      });
      expect(denied.statusCode, label).toBe(403);
      expect(denied.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_FORBIDDEN' } });
    }
    expect(engine.resolveApproval).not.toHaveBeenCalled();

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/v1/runs/r1/approvals/resolve',
      headers: browserIdentity,
      payload: { jobId: 'j1', stepId: 's1', action: 'approve' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(engine.resolveApproval).toHaveBeenCalledOnce();
  });

  // case: S-381.2
  it('derives jobs tenantId from forwarded identity namespaceId instead of x-tenant-id', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    const { app, hostService } = setup();
    const spoofedHeaders = { ...browserIdentity, 'x-tenant-id': 'ns-spoofed' };

    await app.inject({ method: 'POST', url: '/api/v1/jobs', headers: spoofedHeaders, payload: { type: 't' } });
    await app.inject({ method: 'GET', url: '/api/v1/jobs', headers: spoofedHeaders });
    await app.inject({ method: 'GET', url: '/api/v1/jobs/job-1', headers: spoofedHeaders });
    await app.inject({ method: 'POST', url: '/api/v1/jobs/job-1/cancel', headers: spoofedHeaders });

    expect(hostService.submitJob).toHaveBeenCalledWith('ns-real', { type: 't' });
    expect(hostService.listJobs).toHaveBeenCalledWith('ns-real', {});
    expect(hostService.getJob).toHaveBeenCalledWith('ns-real', 'job-1');
    expect(hostService.cancelJob).toHaveBeenCalledWith('ns-real', 'job-1');
  });

  // case: S-381.2
  it('falls back to x-tenant-id when GATEWAY_INTERNAL_SECRET is unset', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    const { app, hostService } = setup();

    await app.inject({ method: 'GET', url: '/api/v1/jobs', headers: { 'x-tenant-id': 'local-tenant' } });
    expect(hostService.listJobs).toHaveBeenCalledWith('local-tenant', {});
  });

  // case: S-381.2
  it('fails closed with 401 when KB_SECURED_MODE=true even if GATEWAY_INTERNAL_SECRET is unset', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const { app, hostService } = setup();

    const response = await app.inject({ method: 'GET', url: '/api/v1/jobs' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    expect(hostService.listJobs).not.toHaveBeenCalled();
  });

  // case: S-381.2
  it('fails closed with 401 when KB_TOPOLOGY=secured even if secret is unset or KB_DEPLOYMENT_MODE=local', async () => {
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', '');
    vi.stubEnv('KB_SECURED_MODE', '');
    vi.stubEnv('KB_TOPOLOGY', 'secured');
    vi.stubEnv('KB_DEPLOYMENT_MODE', 'local');
    const { app, hostService } = setup();

    const response = await app.inject({ method: 'GET', url: '/api/v1/jobs' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ ok: false, error: { code: 'KB_AUTH_REQUIRED' } });
    expect(hostService.listJobs).not.toHaveBeenCalled();
  });
});
