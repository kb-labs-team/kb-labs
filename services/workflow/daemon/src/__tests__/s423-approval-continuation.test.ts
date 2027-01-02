import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERMISSIONS, type InitiatingPrincipalRef } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import type { WorkflowEngine } from '@kb-labs/workflow-engine';
import { JobBroker } from '../job-broker.js';
import { createWorkflowDaemonRbacDeps } from '../rbac-deps.js';
import { createServer } from '../server.js';

const TENANT_ID = 'tenant-s423';
const PROJECT_ID = 'proj-s423';
const INTERNAL_SECRET = 'test-internal-secret-s423';
const NOW = 1_700_000_000_000;

function makePausedRun(initiatingPrincipal: InitiatingPrincipalRef & { authorityValidUntil?: number }): WorkflowRun {
  return {
    id: 'run-paused-1',
    tenantId: TENANT_ID,
    status: 'waiting_approval',
    metadata: {
      workflowId: 'wf-deploy',
      tenantId: TENANT_ID,
      initiatingPrincipal,
      parentExecutionAuthority: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    },
    jobs: [
      {
        id: 'run-paused-1:job-a',
        status: 'waiting_approval',
        steps: [
          {
            id: 'step-approve',
            name: 'Deploy Approval',
            status: 'waiting_approval',
            startedAt: new Date(NOW - 25 * 60 * 60 * 1000).toISOString(),
            spec: {
              id: 'deploy-approval',
              uses: 'builtin:approval',
              with: { message: 'Approve deploy' },
            },
          },
        ],
      },
    ],
  } as unknown as WorkflowRun;
}

describe('POST /api/v1/runs/:runId/approvals/resolve continuation auth (S-423.3)', () => {
  let prevSecret: string | undefined;
  let prevSecured: string | undefined;
  const openServers: Array<{ close: () => Promise<void> }> = [];

  beforeEach(() => {
    prevSecret = process.env.GATEWAY_INTERNAL_SECRET;
    prevSecured = process.env.KB_SECURED_MODE;
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    process.env.KB_SECURED_MODE = 'true';
  });

  afterEach(async () => {
    while (openServers.length > 0) {
      await openServers.pop()?.close();
    }
    if (prevSecret === undefined) {
      delete process.env.GATEWAY_INTERNAL_SECRET;
    } else {
      process.env.GATEWAY_INTERNAL_SECRET = prevSecret;
    }
    if (prevSecured === undefined) {
      delete process.env.KB_SECURED_MODE;
    } else {
      process.env.KB_SECURED_MODE = prevSecured;
    }
  });

  async function setupFixture() {
    const docs = createInMemoryDocumentDatabase();
    const rbac = createWorkflowDaemonRbacDeps(docs, undefined, {
      defaultTenantId: TENANT_ID,
    });
    await rbac.policyRevisions.initializeForNewTenant(TENANT_ID);

    await rbac.users.create({
      userId: 'u-initiator',
      tenantId: TENANT_ID,
      email: 'alice@corp.test',
      status: 'active',
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: 'u-initiator',
      roleId: 'org-member',
      originType: 'manual',
      grantedBy: 'u-operator',
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'project',
      projectId: PROJECT_ID,
      userId: 'u-initiator',
      roleId: 'developer',
      originType: 'manual',
      grantedBy: 'u-operator',
    });

    await rbac.users.create({
      userId: 'u-operator',
      tenantId: TENANT_ID,
      email: 'ops@corp.test',
      status: 'active',
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: 'u-operator',
      roleId: 'org-admin',
      originType: 'manual',
      grantedBy: 'u-operator',
    });

    const issued = await rbac.apiTokens.create({
      userId: 'u-initiator',
      tenantId: TENANT_ID,
      name: 'ci-pat',
      allowedProjectIds: [PROJECT_ID],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    });
    await rbac.apiTokens.revokeByUser(issued.record.tokenId, 'u-initiator');

    const run = makePausedRun({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: issued.record.tokenId,
      credentialId: issued.record.tokenId,
      initiatorUserId: 'u-initiator',
      authorityValidUntil: NOW - 1000,
    });

    const engine = {
      getRun: vi.fn(async (id: string) => (id === run.id ? run : null)),
      answerActivityApproval: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {}),
      getMetrics: vi.fn(async () => ({
        runs: { total: 1, queued: 0, running: 0, success: 0, failed: 0, cancelled: 0, dlq: 0 },
        jobs: { total: 1, queued: 0, running: 0, success: 0, failed: 0 },
      })),
    };

    const logger = mockLogger();
    const jobBroker = new JobBroker(engine as unknown as WorkflowEngine, logger, {} as never);
    const server = await createServer({
      projectId: PROJECT_ID,
      engine: engine as unknown as WorkflowEngine,
      jobBroker,
      logger,
      rbac,
    });
    openServers.push(server);

    const operatorHeaders = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'u-operator',
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: 'pro',
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
      INTERNAL_SECRET,
    );

    return { server, engine, rbac, run, operatorHeaders };
  }

  // case: S-423.3
  it('denies approval resolution with 403 when paused run initiator token is revoked/expired and never resumes engine', async () => {
    const { server, engine, rbac, operatorHeaders } = await setupFixture();

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();
    expect(engine.resolveApproval).not.toHaveBeenCalled();

    const denyEvents = await rbac.securityAudit.listByTenant(TENANT_ID, { outcome: 'deny' });
    expect(denyEvents).toHaveLength(1);
    expect(denyEvents[0]?.action).toBe('workflow.continuation.denied');
  });

  // case: S-423.3
  it('allows explicit audited continuation by an active browser-operator and records security audit event', async () => {
    const { server, engine, rbac, operatorHeaders } = await setupFixture();

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
        explicitContinuationAuthorized: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().data.resolved).toBe(true);
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);

    const events = await rbac.securityAudit.listByTenant(TENANT_ID, {
      action: 'workflow.continuation.operator_authorized',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe('allow');
    expect(events[0]?.actorId).toBe('u-operator');
  });

  // case: S-423.3
  it('fails closed with 403 in secured mode when options.rbac is not configured', async () => {
    const run = makePausedRun({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: 'pat-1',
      credentialId: 'pat-1',
      initiatorUserId: 'u-initiator',
      authorityValidUntil: NOW + 60_000,
    });
    const engine = {
      getRun: vi.fn(async (id: string) => (id === run.id ? run : null)),
      answerActivityApproval: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {}),
      getMetrics: vi.fn(async () => ({
        runs: { total: 1, queued: 0, running: 0, success: 0, failed: 0, cancelled: 0, dlq: 0 },
        jobs: { total: 1, queued: 0, running: 0, success: 0, failed: 0 },
      })),
    };
    const logger = mockLogger();
    const jobBroker = new JobBroker(engine as unknown as WorkflowEngine, logger, {} as never);
    const server = await createServer({
      projectId: PROJECT_ID,
      engine: engine as unknown as WorkflowEngine,
      jobBroker,
      logger,
    });
    openServers.push(server);

    const headers = forwardedIdentityHeaders(
      {
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'u-operator',
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: 'pro',
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
      INTERNAL_SECRET,
    );

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();
    expect(engine.resolveApproval).not.toHaveBeenCalled();
  });

  // case: S-423.3
  it('fails closed with 403 in secured mode when run metadata is missing initiatingPrincipal', async () => {
    const { server, engine, run, operatorHeaders } = await setupFixture();
    const meta = run.metadata as Record<string, unknown>;
    delete meta.initiatingPrincipal;

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();
    expect(engine.resolveApproval).not.toHaveBeenCalled();
  });

  // case: S-423.3
  it('enforces submittedExecutionCeiling and credentialConstraints on active PAT approval resume', async () => {
    const { server, engine, rbac, run, operatorHeaders } = await setupFixture();
    const activeToken = await rbac.apiTokens.create({
      userId: 'u-initiator',
      tenantId: TENANT_ID,
      name: 'active-ci-pat',
      allowedProjectIds: [PROJECT_ID],
      allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    });
    const meta = run.metadata as Record<string, unknown>;

    // 1. Disallowed projectId in credentialConstraints -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: activeToken.record.tokenId,
      credentialId: activeToken.record.tokenId,
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      credentialConstraints: {
        allowedProjectIds: ['other-project'],
        allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
    };
    const wrongProjectRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(wrongProjectRes.statusCode).toBe(403);
    expect(wrongProjectRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // 2. submittedExecutionCeiling omits WORKFLOWS_WRITE -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: activeToken.record.tokenId,
      credentialId: activeToken.record.tokenId,
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ],
      credentialConstraints: {
        allowedProjectIds: [PROJECT_ID],
        allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
    };
    const ceilingRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(ceilingRes.statusCode).toBe(403);
    expect(ceilingRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // 3. credentialConstraints.allowedPermissions omits WORKFLOWS_WRITE -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: activeToken.record.tokenId,
      credentialId: activeToken.record.tokenId,
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      credentialConstraints: {
        allowedProjectIds: [PROJECT_ID],
        allowedPermissions: [PERMISSIONS.WORKFLOWS_READ],
      },
    };
    const allowedPermsRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(allowedPermsRes.statusCode).toBe(403);
    expect(allowedPermsRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // 4. All ceilings & constraints allow WORKFLOWS_WRITE -> 200
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'pat',
      principalId: activeToken.record.tokenId,
      credentialId: activeToken.record.tokenId,
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      credentialConstraints: {
        allowedProjectIds: [PROJECT_ID],
        allowedPermissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
    };
    const allowedRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(allowedRes.statusCode).toBe(200);
    expect(allowedRes.json().data.resolved).toBe(true);
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);
  });

  // case: S-423.3
  it('denies proxy-session approval resume when authority is expired or unbounded unless browser-operator explicitly authorizes', async () => {
    const { server, engine, rbac, run, operatorHeaders } = await setupFixture();
    const meta = run.metadata as Record<string, unknown>;

    // 1. Unbounded proxy-session (no authorityValidUntil) -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'proxy-session',
      principalId: 'u-initiator',
      credentialId: 'proxy:u-initiator',
      initiatorUserId: 'u-initiator',
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    };
    const unboundedRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(unboundedRes.statusCode).toBe(403);
    expect(unboundedRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // 2. Expired proxy-session -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'proxy-session',
      principalId: 'u-initiator',
      credentialId: 'proxy:u-initiator',
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() - 10_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    };
    const expiredRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });
    expect(expiredRes.statusCode).toBe(403);
    expect(expiredRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // 3. Explicit continuation by active browser-operator -> 200 + audited
    const operatorRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
        explicitContinuationAuthorized: true,
      },
    });
    expect(operatorRes.statusCode).toBe(200);
    expect(operatorRes.json().data.resolved).toBe(true);
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);

    const events = await rbac.securityAudit.listByTenant(TENANT_ID, {
      action: 'workflow.continuation.operator_authorized',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.details?.initiatorPrincipalType).toBe('proxy-session');
  });

  // case: S-423.3
  it('rejects non-finite/missing authorityValidUntil on proxy-session and synthetic proxy:/user: human credentials, and inactive/missing session families on human credentials', async () => {
    const { server, engine, rbac, run, operatorHeaders } = await setupFixture();
    const meta = run.metadata as Record<string, unknown>;

    const resolvePayload = {
      jobId: 'run-paused-1:job-a',
      stepId: 'step-approve',
      action: 'approve',
    };

    // (a) proxy-session without finite unexpired authorityValidUntil (Infinity, NaN, missing, past)
    for (const badDeadline of [undefined, Number.POSITIVE_INFINITY, Number.NaN, Date.now() - 1_000]) {
      meta.initiatingPrincipal = {
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        principalKind: 'proxy-session',
        principalId: 'u-initiator',
        credentialId: 'proxy:u-initiator',
        initiatorUserId: 'u-initiator',
        ...(badDeadline !== undefined ? { authorityValidUntil: badDeadline } : {}),
        submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      };
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/run-paused-1/approvals/resolve',
        headers: operatorHeaders,
        payload: resolvePayload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    }

    // (b) synthetic proxy: human without finite unexpired authorityValidUntil
    for (const badDeadline of [undefined, Number.POSITIVE_INFINITY, Number.NaN, Date.now() - 1_000]) {
      meta.initiatingPrincipal = {
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        principalKind: 'human',
        principalId: 'u-initiator',
        credentialId: 'proxy:u-initiator',
        initiatorUserId: 'u-initiator',
        ...(badDeadline !== undefined ? { authorityValidUntil: badDeadline } : {}),
        submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      };
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/run-paused-1/approvals/resolve',
        headers: operatorHeaders,
        payload: resolvePayload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    }

    // (c) synthetic user: human without finite unexpired authorityValidUntil
    for (const badDeadline of [undefined, Number.POSITIVE_INFINITY, Number.NaN, Date.now() - 1_000]) {
      meta.initiatingPrincipal = {
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        principalKind: 'human',
        principalId: 'u-initiator',
        credentialId: 'user:u-initiator',
        initiatorUserId: 'u-initiator',
        ...(badDeadline !== undefined ? { authorityValidUntil: badDeadline } : {}),
        submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      };
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/run-paused-1/approvals/resolve',
        headers: operatorHeaders,
        payload: resolvePayload,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    }

    // (d1) human credential with inactive session family -> 403
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'human',
      principalId: 'u-initiator',
      credentialId: 'fam-inactive-1',
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    };
    const inactiveRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: resolvePayload,
    });
    expect(inactiveRes.statusCode).toBe(403);
    expect(inactiveRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // (d2) human credential when rbac.sessions is absent -> 403
    const rbacWithoutSessions = {
      ...rbac,
      sessions: undefined,
    } as unknown as typeof rbac;
    const serverNoSessions = await createServer({
      projectId: PROJECT_ID,
      engine: engine as unknown as WorkflowEngine,
      jobBroker: new JobBroker(engine as unknown as WorkflowEngine, mockLogger(), {} as never),
      logger: mockLogger(),
      rbac: rbacWithoutSessions,
    });
    openServers.push(serverNoSessions);
    const noSessionsRes = await serverNoSessions.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: resolvePayload,
    });
    expect(noSessionsRes.statusCode).toBe(403);
    expect(noSessionsRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).not.toHaveBeenCalled();

    // (e) human credential with valid finite unexpired deadline on synthetic user: -> 200
    meta.initiatingPrincipal = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'human',
      principalId: 'u-initiator',
      credentialId: 'user:u-initiator',
      initiatorUserId: 'u-initiator',
      authorityValidUntil: Date.now() + 60_000,
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
    };
    const validSyntheticRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: resolvePayload,
    });
    expect(validSyntheticRes.statusCode).toBe(200);
    expect(validSyntheticRes.json().data.resolved).toBe(true);
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);
  });

  // case: S-423.3
  it('allows short (<24h) approval resolution to record the decision so the worker enforces live PAT revocation per S-403.7, unless explicitContinuationAuthorized is set', async () => {
    const { server, engine, run, operatorHeaders } = await setupFixture();
    run.jobs[0]!.steps[0]!.startedAt = new Date(Date.now() - 5_000).toISOString();

    const shortRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
      },
    });

    expect(shortRes.statusCode).toBe(200);
    expect(shortRes.json().data.resolved).toBe(true);
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);

    const explicitDeniedRes = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run-paused-1/approvals/resolve',
      headers: operatorHeaders,
      payload: {
        jobId: 'run-paused-1:job-a',
        stepId: 'step-approve',
        action: 'approve',
        explicitContinuationAuthorized: false,
      },
    });

    expect(explicitDeniedRes.statusCode).toBe(403);
    expect(explicitDeniedRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(engine.answerActivityApproval).toHaveBeenCalledTimes(1);
  });
});
