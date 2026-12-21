import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import type { ILogger } from '@kb-labs/core-platform';
import type { StateStore, WorkflowEngine, WorkflowOperationResult } from '@kb-labs/workflow-engine';
import type { JobRun, StepRun, StepSpec, WorkflowRun } from '@kb-labs/workflow-contracts';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';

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

describe('workflow worker secret redaction and env filtering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('never persists plaintext stepSecrets in resolvedInputs or error logs and filters unsafe env keys', async () => {
    const secretValue = 'super-secret-token-value-987654321';
    const runId = 'run-secret-redaction';
    const jobId = `${runId}:job`;
    const run: Record<string, unknown> = {
      id: runId,
      tenantId: 'tenant-a',
      secrets: ['MY_API_KEY'],
      env: {
        SAFE_ENV: 'ok',
        NODE_OPTIONS: '--require=/tmp/evil.js',
        GATEWAY_INTERNAL_SECRET: 'leaked-gateway-secret',
      },
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'secret-job',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: [{
          id: 'step-1',
          name: 'step-1',
          status: 'queued' as StepRun['status'],
          spec: {
            name: 'step-1',
            uses: 'plugin:test/handler',
            secrets: ['MY_API_KEY'],
            with: {
              token: 'kbl_pat_abcdefghijklmnop1234',
              env: {
                LD_PRELOAD: '/tmp/evil.so',
                ORDINARY: 'visible',
              },
            },
          } as StepSpec,
        }],
      }],
    };

    let savedResolvedInputs: Record<string, unknown> | undefined;
    const errorCalls: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const logger: ILogger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      fatal: vi.fn(),
      error: vi.fn((msg: string, _err?: Error, meta?: Record<string, unknown>) => {
        errorCalls.push({ msg, meta });
      }),
      flush: vi.fn(async () => {}),
      child: () => logger,
    };

    mockRunnerExecute.mockResolvedValue({
      status: 'failed',
      error: { message: 'boom', code: 'ERR_BOOM' },
    });

    let settledResolve!: () => void;
    const settled = new Promise<void>((resolve) => { settledResolve = resolve; });

    let dequeued = false;
    const stateStore = {
      updateRunIfRetrying: vi.fn(async () => true),
      updateStep: vi.fn(async (_r: string, _j: string, _s: string, updater: (draft: StepRun) => void) => {
        const draft = (run.jobs as Array<{ steps: StepRun[] }>)[0]!.steps[0]!;
        updater(draft);
        savedResolvedInputs = draft.resolvedInputs as Record<string, unknown> | undefined;
      }),
    } as unknown as Pick<StateStore, 'updateStep' | 'updateRunIfRetrying'>;

    const engine = {
      maxWorkflowDepth: 3,
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (dequeued) { return null; }
        dequeued = true;
        return {
          id: `${runId}:q`,
          runId,
          jobId,
          priority: 'normal' as const,
          enqueuedAt: new Date().toISOString(),
          availableAt: Date.now(),
          jobName: 'secret-job',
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
      resolve: vi.fn(async (names: string[]) =>
        Object.fromEntries(names.map((name) => [name, secretValue])),
      ),
    };

    const worker = await createWorkflowWorker({
      engine,
      secretProvider,
      cliApi: {} as IEntityRegistry,
      logger,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: () => undefined,
      },
      workspaceRoot: '/tmp/ws',
      projectId: 'proj-1',
      concurrency: 1,
    });

    const startPromise = worker.start();
    await settled;
    await worker.stop();
    await startPromise;

    expect(savedResolvedInputs).toBeDefined();
    const serializedInputs = JSON.stringify(savedResolvedInputs);
    expect(serializedInputs).not.toContain(secretValue);
    expect(serializedInputs).not.toContain('kbl_pat_abcdefghijklmnop1234');
    expect(serializedInputs).not.toContain('leaked-gateway-secret');
    expect(serializedInputs).not.toContain('/tmp/evil.js');
    expect(serializedInputs).not.toContain('/tmp/evil.so');

    const savedEnv = savedResolvedInputs?.env as Record<string, unknown>;
    expect(savedEnv.MY_API_KEY).toBe('[REDACTED]');
    expect(savedEnv.NODE_OPTIONS).toBeUndefined();
    expect(savedEnv.GATEWAY_INTERNAL_SECRET).toBeUndefined();
    expect(savedEnv.LD_PRELOAD).toBeUndefined();
    expect(savedEnv.ORDINARY).toBe('visible');

    // Runner still gets real secret in context.secrets, and unsafe env keys remain filtered.
    const executeArg = mockRunnerExecute.mock.calls[0]?.[0] as {
      spec: { with?: { env?: Record<string, unknown> } };
      context: { secrets?: Record<string, unknown> };
    };
    expect(executeArg.context.secrets?.MY_API_KEY).toBe(secretValue);
    expect(executeArg.spec.with?.env?.NODE_OPTIONS).toBeUndefined();
    expect(executeArg.spec.with?.env?.GATEWAY_INTERNAL_SECRET).toBeUndefined();
    expect(executeArg.spec.with?.env?.LD_PRELOAD).toBeUndefined();

    // Error log uses summarized resolvedInputs (env keys only, no secret/env values).
    const stepFailedLog = errorCalls.find((c) => c.msg === 'Step failed');
    expect(stepFailedLog).toBeDefined();
    const failedSerialized = JSON.stringify(stepFailedLog?.meta?.resolvedInputs);
    expect(failedSerialized).not.toContain(secretValue);
    expect(failedSerialized).not.toContain('visible');
    expect(failedSerialized).toContain('declaredSecretKeys');
  });
});
