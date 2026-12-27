import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { OperationObserver } from '@kb-labs/shared-http';
import type { WorkflowEngine } from '@kb-labs/workflow-engine';
import type { WorkflowHostService } from '../../host/workflow-host-service.js';
import { registerWorkflowsAPI } from '../workflows-api.js';

function buildSyntheticSecrets() {
  return {
    openai: ['sk', 'proj' + 'AbCdEf1234567890XyZ'].join('-'),
    anthropic: ['sk', 'ant', 'api03' + 'AbCdEf1234567890XyZ'].join('-'),
    awsAccessKey: ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
    postgresUri: ['postgres://', 'admin', ':', 's3cr3tpass', '@db.internal:5432/app'].join(''),
    kbPat: ['kbl', 'pat', 'fixturetokenvalue12345'].join('_'),
  };
}

describe('F-SV-08: workflows-api logs and SSE one-way secret redaction', () => {
  let app: FastifyInstance;
  let secrets: ReturnType<typeof buildSyntheticSecrets>;
  let listeners: Array<(event: { type: string; runId: string; sequence: number; jobId?: string; stepId?: string; payload?: unknown }) => void>;

  beforeEach(() => {
    app = Fastify({ logger: false });
    secrets = buildSyntheticSecrets();
    listeners = [];

    const hostService = {
      getRun: vi.fn(async () => ({
        id: 'r1',
        status: 'running',
        eventSequence: 0,
        jobs: [],
      })),
      getRunLogs: vi.fn(async () => [
        {
          timestamp: '2026-01-01T00:00:00.000Z',
          level: 'error',
          message: `Failed with ${secrets.openai} and ${secrets.postgresUri}`,
          error: `Anthropic ${secrets.anthropic} AWS ${secrets.awsAccessKey} PAT ${secrets.kbPat}`,
        },
      ]),
    } as unknown as WorkflowHostService;

    const engine = {
      getRun: vi.fn(async () => ({
        id: 'r1',
        status: 'running',
        eventSequence: 0,
        jobs: [],
        error: { message: `Snapshot error ${secrets.openai}` },
      })),
      subscribeToRunEvents: vi.fn((_runId: string, listener: (event: { type: string; runId: string; sequence: number; jobId?: string; stepId?: string; payload?: unknown }) => void) => {
        listeners.push(listener);
        return () => {
          const idx = listeners.indexOf(listener);
          if (idx >= 0) { listeners.splice(idx, 1); }
        };
      }),
    } as unknown as WorkflowEngine;

    const observability: OperationObserver = {
      recordOperation: vi.fn(),
      observeOperation: async (_name, fn) => fn(),
    };

    registerWorkflowsAPI({
      server: app,
      hostService,
      engine,
      logger: new NoOpLogger(),
      observability,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('redacts secret patterns in GET /api/v1/runs/:runId/logs via redactSecretsOneWay', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/runs/r1/logs' });
    expect(res.statusCode).toBe(200);
    const body = res.body;
    expect(body).not.toContain(secrets.openai);
    expect(body).not.toContain(secrets.anthropic);
    expect(body).not.toContain(secrets.awsAccessKey);
    expect(body).not.toContain(secrets.postgresUri);
    expect(body).not.toContain(secrets.kbPat);
    expect(body).toContain('[REDACTED:');
  });

  it('redacts secret patterns in emitted SSE frames on GET /api/v1/runs/:runId/events', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const responsePromise = fetch(`${address}/api/v1/runs/r1/events`);

    await vi.waitFor(() => expect(listeners.length).toBe(1), { timeout: 1000 });
    listeners[0]?.({
      type: 'step.log',
      runId: 'r1',
      sequence: 1,
      jobId: 'job-1',
      stepId: 'step-1',
      payload: {
        message: `Connected using ${secrets.postgresUri} and ${secrets.openai}`,
        error: `Denied with ${secrets.anthropic} / ${secrets.awsAccessKey} / ${secrets.kbPat}`,
      },
    });
    listeners[0]?.({
      type: 'run.failed',
      runId: 'r1',
      sequence: 2,
      payload: {
        status: 'failed',
        error: { message: `Fatal ${secrets.openai}` },
      },
    });

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(secrets.openai);
    expect(text).not.toContain(secrets.anthropic);
    expect(text).not.toContain(secrets.awsAccessKey);
    expect(text).not.toContain(secrets.postgresUri);
    expect(text).not.toContain(secrets.kbPat);
    expect(text).toContain('[REDACTED:');
  });
});
