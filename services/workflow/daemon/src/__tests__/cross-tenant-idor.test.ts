import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import type { WorkflowEngine } from '@kb-labs/workflow-engine';
import type { JobBroker } from '../job-broker.js';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';
import { WorkflowHostService } from '../host/workflow-host-service.js';
import { registerWorkflowsAPI } from '../api/workflows-api.js';
import { registerApprovalsAPI } from '../api/approvals-api.js';
import { registerCronAPI } from '../api/cron-api.js';
import { registerStatsAPI } from '../api/stats-api.js';

const SECRET = 'cross-tenant-test-secret';

function headersFor(tenantId: string): Record<string, string> {
  return forwardedIdentityHeaders(
    {
      type: 'user',
      source: 'browser-session',
      userId: `user-${tenantId}`,
      namespaceId: tenantId,
      tier: 'pro',
      permissions: ['workflows:read', 'workflows:write'],
    },
    SECRET,
  );
}

function makeRun(id: string, tenantId: string, status: WorkflowRun['status'] = 'running'): WorkflowRun {
  return {
    id,
    name: 'test-wf',
    version: '1.0.0',
    status,
    tenantId,
    activityTenantId: tenantId,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    eventSequence: 1,
    trigger: { type: 'manual' },
    inputs: {},
    env: {},
    metadata: { workflowId: 'wf-1' },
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
            spec: { id: 'approve', name: 'approve', uses: 'builtin:approval', with: {} },
          },
        ],
      },
    ],
  } as unknown as WorkflowRun;
}

describe('Workflow cross-tenant IDOR protection', () => {
  let app: FastifyInstance;
  let runs: WorkflowRun[];
  let signalLocalShellCancellation: ReturnType<typeof vi.fn>;
  let subscribeToRunEvents: ReturnType<typeof vi.fn>;
  const previousSecret = process.env.GATEWAY_INTERNAL_SECRET;

  beforeEach(async () => {
    process.env.GATEWAY_INTERNAL_SECRET = SECRET;
    runs = [
      makeRun('aaaa1111-0000-0000-0000-000000000001', 'tenant-a'),
      makeRun('bbbb2222-0000-0000-0000-000000000002', 'tenant-b'),
    ];
    signalLocalShellCancellation = vi.fn();
    subscribeToRunEvents = vi.fn(() => () => {});

    const engine = {
      getRun: vi.fn(async (id: string) => runs.find((r) => r.id === id) ?? null),
      getAllRuns: vi.fn(async () => runs),
      getActiveExecutions: vi.fn(async () => runs),
      cancelRun: vi.fn(async (id: string) => {
        const target = runs.find((r) => r.id === id);
        if (target) { target.status = 'cancelled'; }
      }),
      signalLocalShellCancellation,
      subscribeToRunEvents,
      resolveApproval: vi.fn(async () => {}),
    } as unknown as WorkflowEngine;

    const jobBroker = {
      getRunLogs: vi.fn(async () => [{ message: 'log entry' }]),
    } as unknown as JobBroker;

    const logger = mockLogger();
    const observability = {
      observeOperation: (_name: string, fn: () => unknown) => fn(),
    };
    const hostService = new WorkflowHostService({ engine, jobBroker, logger });

    app = Fastify({ logger: false });
    registerWorkflowsAPI({
      server: app,
      hostService,
      engine,
      logger,
      observability: observability as never,
    });
    registerApprovalsAPI({
      server: app,
      hostService,
      engine,
      logger,
      observability: observability as never,
    });
    registerCronAPI({
      server: app,
      hostService,
      logger,
      observability: observability as never,
    });
    registerStatsAPI({
      server: app,
      hostService,
      logger,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    if (previousSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
    else { process.env.GATEWAY_INTERNAL_SECRET = previousSecret; }
  });

  it('filters listRuns and listWorkflowRuns to caller tenant', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/runs',
      headers: headersFor('tenant-a'),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: { runs: Array<{ id: string }>; total: number } };
    expect(body.data.total).toBe(1);
    expect(body.data.runs.map((r) => r.id)).toEqual(['aaaa1111-0000-0000-0000-000000000001']);

    const wfRes = await app.inject({
      method: 'GET',
      url: '/api/v1/workflows/wf-1/runs',
      headers: headersFor('tenant-a'),
    });
    expect(wfRes.statusCode).toBe(200);
    const wfBody = wfRes.json() as { data: { runs: Array<{ id: string }>; total: number } };
    expect(wfBody.data.total).toBe(1);
    expect(wfBody.data.runs.map((r) => r.id)).toEqual(['aaaa1111-0000-0000-0000-000000000001']);
  });

  it('returns 404 for cross-tenant runId and <=8 char prefix lookup', async () => {
    const fullId = 'bbbb2222-0000-0000-0000-000000000002';
    for (const candidate of [fullId, 'bbbb2222']) {
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${candidate}`,
        headers: headersFor('tenant-a'),
      });
      expect(getRes.statusCode, candidate).toBe(404);

      const logsRes = await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${candidate}/logs`,
        headers: headersFor('tenant-a'),
      });
      expect(logsRes.statusCode, candidate).toBe(404);

      const cancelRes = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${candidate}/cancel`,
        headers: headersFor('tenant-a'),
      });
      expect(cancelRes.statusCode, candidate).toBe(404);

      const approvalsRes = await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${candidate}/approvals`,
        headers: headersFor('tenant-a'),
      });
      expect(approvalsRes.statusCode, candidate).toBe(404);

      const resolveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${candidate}/approvals/resolve`,
        headers: headersFor('tenant-a'),
        payload: { jobId: `${fullId}:job-1`, stepId: 'step-1', action: 'approve' },
      });
      expect(resolveRes.statusCode, candidate).toBe(404);
    }

    // Must not signal local shell cancellation on unauthorized cross-tenant cancel.
    expect(signalLocalShellCancellation).not.toHaveBeenCalled();
  });

  it('rejects cross-tenant SSE /events with 404 BEFORE subscribing to eventBus', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/runs/bbbb2222-0000-0000-0000-000000000002/events',
      headers: headersFor('tenant-a'),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND' } });
    expect(subscribeToRunEvents).not.toHaveBeenCalled();
  });

  it('rejects host-runner credential source on POST /api/v1/workflows/:id/runs', async () => {
    const hostHeaders = forwardedIdentityHeaders(
      {
        type: 'machine',
        source: 'host-runner',
        userId: 'host-1',
        namespaceId: 'tenant-a',
        tier: 'pro',
        permissions: ['workflow:write'],
      },
      SECRET,
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/wf-1/runs',
      headers: hostHeaders,
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });
});
