import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { WorktreeWorkspaceAdapter } from '@kb-labs/adapters-workspace-worktree';
import { parse } from 'yaml';
import { mockLogger } from '@kb-labs/shared-testing';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import type { StateStore, WorkflowEngine, WorkflowOperationResult } from '@kb-labs/workflow-engine';
import { WorkflowSpecSchema, type JobRun, type StepRun, type StepSpec, type WorkflowRun } from '@kb-labs/workflow-contracts';
import { EnvSecretProvider } from '@kb-labs/workflow-engine';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';

// Mock SandboxRunner — worker tests verify orchestration, not plugin resolution.
// SandboxRunner is tested separately in workflow-runtime.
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

import { buildWorkflowStepEnvironment, createWorkflowWorker } from '../worker.js';

type PatchWorkerEngineFixture = Partial<Omit<WorkflowEngine, 'getStateStore'>> & {
  getStateStore(): Pick<StateStore, 'updateStep' | 'updateRun'>;
};

type WorkerRunTestDouble = Omit<Partial<WorkflowRun>, 'jobs'> & {
  jobs: Array<Omit<Partial<JobRun>, 'steps'> & {
    steps: Array<Partial<StepRun> & {
      spec: StepSpec;
      outputs?: Record<string, unknown>;
      error?: { message: string; code?: string };
    }>
  }>
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('workflow worker lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunnerExecute.mockResolvedValue({ status: 'success', outputs: { ok: true } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // case: S-198.6
  it('passes platform, project and worktree roots to workflow steps', () => {
    expect(buildWorkflowStepEnvironment({
      platformRoot: '/opt/kb-platform',
      projectRoot: '/home/user/repository',
      projectId: 'project-123',
      workspaceRoot: '/home/user/repository/.worktrees/run-1',
      runEnv: { KB_PLATFORM_ROOT: '/wrong', CUSTOM: 'value' },
    })).toEqual({
      KB_PLATFORM_ROOT: '/opt/kb-platform',
      KB_PROJECT_ROOT: '/home/user/repository',
      KB_PROJECT_ID: 'project-123',
      KB_WORKSPACE_ROOT: '/home/user/repository/.worktrees/run-1',
      CUSTOM: 'value',
    });
  });

  it('processes a job with steps and delegates execution to runner', async () => {
    const runId = `run-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: [{
          id: 'step-1',
          name: 'step-1',
          status: 'queued' as StepRun['status'],
          spec: { name: 'step-1', uses: 'plugin:test/handler', with: { key: 'value' } },
        }],
      }],
    } satisfies WorkerRunTestDouble;

    const completion = createDeferred<void>();

    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return {
          id: `${runId}:queue`,
          runId,
          jobId,
          priority: 'normal',
          enqueuedAt: new Date().toISOString(),
          availableAt: Date.now(),
          jobName: 'test-job',
        };
      },
      async getRun(requestedRunId: string): Promise<WorkflowRun | null> {
        return requestedRunId === runId ? run as unknown as WorkflowRun : null;
      },
      async markJobStarted() {
        run.jobs[0]!.status = 'running';
      },
      async markJobCompleted(): Promise<WorkflowOperationResult> {
        run.jobs[0]!.status = 'success';
        completion.resolve();
        return { ancillaryFailures: [] };
      },
      async markJobFailed(_r: string, _j: string, error: Error): Promise<WorkflowOperationResult> {
        completion.reject(error);
        return { ancillaryFailures: [] };
      },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: vi.fn(() => ({
        updateStep: vi.fn(async () => {}),
      }) as unknown as StateStore),
    } satisfies Partial<WorkflowEngine>;

    const logger = mockLogger();

    const cliApi = {} satisfies Partial<IEntityRegistry>;
    const executionBackend = createWorkflowExecutionBackendFixture();
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: cliApi as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: executionBackend.backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();
    await Promise.race([
      completion.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    expect(run.jobs[0]!.status).toBe('success');
    expect(mockRunnerExecute).toHaveBeenCalledOnce();
    // Verify runner received the step spec and context
    const call = mockRunnerExecute.mock.calls[0]?.[0];
    expect(call.spec).toMatchObject({
      uses: 'plugin:test/handler',
      with: { key: 'value', env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    });
    expect(call.workspace).toBe('/tmp/test-workspace');
  });

  // case: S-027.7
  it.each([
    { name: 'drains live output before marking the step complete', hangs: false },
    { name: 'bounds a live publication that never settles', hangs: true },
  ])('$name', async ({ hangs }) => {
    const runId = `run-live-log-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: [{
          id: 'step-1',
          name: 'After gate',
          status: 'queued' as StepRun['status'],
          spec: { name: 'After gate', uses: 'builtin:shell', with: { command: 'echo after approval' } },
        }],
      }],
    } satisfies WorkerRunTestDouble;
    const completion = createDeferred<void>();
    const publishStarted = createDeferred<void>();
    const allowPublish = createDeferred<void>();
    const order: string[] = [];

    let queueDrained = false;
    const engine = {
      async trackLocalShellExecution() { return { signal: new AbortController().signal, finish() {} }; },
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return {
          id: `${runId}:queue`, runId, jobId, priority: 'normal' as const,
          enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'test-job',
        };
      },
      async getRun(requestedRunId: string): Promise<WorkflowRun | null> {
        return requestedRunId === runId ? run as unknown as WorkflowRun : null;
      },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted(): Promise<WorkflowOperationResult> {
        run.jobs[0]!.status = 'success';
        completion.resolve();
        return { ancillaryFailures: [] };
      },
      async markJobFailed(_r: string, _j: string, error: Error): Promise<WorkflowOperationResult> {
        completion.reject(error);
        return { ancillaryFailures: [] };
      },
      async markStepStarted() { return true; },
      async markStepCompleted() { order.push('step completed'); },
      async markStepFailed() {},
      async markJobInterrupted() {},
      async publishLog() {
        publishCallCount += 1;
        publishStarted.resolve();
        if (hangs) {
          await allowPublish.promise;
        }
        await allowPublish.promise;
        order.push('log published');
      },
      getStateStore: vi.fn(() => ({ updateStep: vi.fn(async () => {}) }) as unknown as StateStore),
    } satisfies Partial<WorkflowEngine>;

    let publishCallCount = 0;
    const logger = mockLogger();
    mockRunnerExecute.mockImplementationOnce(async (input) => {
      const logCount = hangs ? 300 : 1;
      for (let lineNo = 1; lineNo <= logCount; lineNo += 1) {
        input.context.onLog?.({
          level: 'info', message: 'after approval', stream: 'stdout', lineNo,
          timestamp: new Date().toISOString(),
        });
      }
      return { status: 'success', outputs: { stdout: 'after approval\n' } };
    });

    const executionBackend = createWorkflowExecutionBackendFixture();
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: executionBackend.backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const workerRun = worker.start();
    try {
      await Promise.race([
        publishStarted.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('live log publish timeout')), 3000)),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(order).toEqual([]);

      if (!hangs) {
        allowPublish.resolve();
      }
      await Promise.race([
        completion.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 5000)),
      ]);
      expect(order).toEqual(hangs ? ['step completed'] : ['log published', 'step completed']);
      if (hangs) {
        expect(publishCallCount).toBe(1);
        expect(logger.messages.some((entry) => entry.msg.includes('queue is full') && entry.meta?.maxQueued === 256)).toBe(true);
        expect(logger.messages.some((entry) => entry.msg.includes('did not drain before step completion'))).toBe(true);
        allowPublish.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(publishCallCount).toBe(1);
        expect(order).toEqual(['step completed', 'log published']);
      }
    } finally {
      allowPublish.resolve();
      await worker.stop();
      await workerRun;
    }
  });

  // case: S-028.4, S-028.5
  it('projects parent values, preserves production logs, and redacts declared secret values', async () => {
    const sentinel = 'w01-worker-secret-should-not-escape';
    const hookSentinel = 'w01-hook-only-secret-should-not-escape';
    vi.stubEnv('KB_W01_PARENT_SENTINEL', 'undeclared-parent-value');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('KB_SECRET_W01_WORKER', sentinel);
    vi.stubEnv('KB_SECRET_W01_HOOK', hookSentinel);
    const runId = `run-env-safety-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      name: 'env-safety',
      version: '1',
      status: 'running',
      eventSequence: 0,
      createdAt: new Date().toISOString(),
      queuedAt: new Date().toISOString(),
      trigger: { type: 'manual' },
      env: { NODE_ENV: 'production' },
      secrets: ['W01_WORKER'],
      jobs: [{
        id: jobId,
        runId,
        jobName: 'env-safety',
        status: 'queued',
        eventSequence: 0,
        runsOn: 'sandbox',
        queuedAt: new Date().toISOString(),
        attempt: 0,
        hooks: { pre: [{ name: 'hook-secret', secrets: ['W01_HOOK'] }] },
        steps: [{
          id: 'step-1',
          runId,
          jobId,
          name: 'step-1',
          index: 0,
          status: 'queued',
          eventSequence: 0,
          attempt: 0,
          queuedAt: new Date().toISOString(),
          spec: { name: 'step-1', uses: 'plugin:test/handler', with: { env: { NODE_ENV: 'step-value', W01_WORKER: sentinel } } },
        }],
      }],
    } satisfies WorkflowRun;
    const completion = createDeferred<void>();
    let queueDrained = false;
    const stateStore = { updateStep: vi.fn(async () => null) } satisfies Partial<StateStore>;
    const engine = {
      async trackLocalShellExecution() { return { signal: new AbortController().signal, finish() {} }; },
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return {
          id: `${runId}:queue`,
          runId,
          jobId,
          priority: 'normal',
          enqueuedAt: new Date().toISOString(),
          availableAt: Date.now(),
          jobName: 'env-safety',
        };
      },
      async getRun(id: string) { return id === runId ? run : null; },
      async markJobStarted() {},
      async markJobCompleted(): Promise<WorkflowOperationResult> { completion.resolve(); return { ancillaryFailures: [] }; },
      async markJobFailed(_runId: string, _jobId: string, error: Error): Promise<WorkflowOperationResult> { completion.reject(error); return { ancillaryFailures: [] }; },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: vi.fn(() => stateStore as unknown as StateStore),
    } satisfies Partial<WorkflowEngine>;
    const logger = mockLogger();
    mockRunnerExecute.mockImplementationOnce(async (request: { spec: { with?: Record<string, unknown> }; context: { env: Record<string, string>; secrets: Record<string, string>; logger: { info(message: string, meta?: Record<string, unknown>): void } } }) => {
      expect(request.context.env).not.toHaveProperty('KB_W01_PARENT_SENTINEL');
      expect(request.context.env.PATH).toBe(process.env.PATH);
      expect(request.context.env.HOME).toBe(process.env.HOME);
      expect(request.context.env.KB_PLATFORM_ROOT).toBe('/opt/kb-platform');
      expect(request.context.env.KB_WORKSPACE_ROOT).toBe('/tmp/test-workspace');
      expect(request.context.secrets.W01_WORKER).toBe(sentinel);
      expect((request.spec.with?.env as Record<string, string>).NODE_ENV).toBe('production');
      expect((request.spec.with?.env as Record<string, string>).W01_WORKER).toBe(sentinel);
      request.context.logger.info('Step diagnostic while running in production', {
        envKeys: Object.keys(request.context.env),
        hookValue: hookSentinel,
      });
      return { status: 'success', outputs: {} };
    });
    const cliApi = {} satisfies Partial<IEntityRegistry>;
    const executionBackend = createWorkflowExecutionBackendFixture();
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: cliApi as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platformRoot: '/opt/kb-platform',
      platform: {
        executionBackend: executionBackend.backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();
    await Promise.race([
      completion.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    const logOutput = JSON.stringify(logger.messages);
    expect(logOutput).not.toContain(sentinel);
    expect(logOutput).not.toContain(hookSentinel);
    expect(logOutput).toContain('production');
    expect(logOutput).toContain('declaredSecretKeys');
    expect(logOutput).toContain('W01_WORKER');
    expect(logOutput).not.toContain('"NODE_ENV":"production"');
  });

  it('persists workflow identity when a worker starts a child workflow', async () => {
    const runId = 'parent-run';
    const childRunId = 'child-run';
    const finished = createDeferred<void>();
    const parentRun = {
      id: runId,
      name: 'parent-name-is-not-identity',
      tenantId: 'default',
      env: {},
      metadata: { workflowId: 'parent-workflow' },
      trigger: { type: 'manual', actor: 'tester' },
      jobs: [{
        id: 'parent-job',
        jobName: 'main',
        status: 'queued',
        attempt: 0,
        steps: [{
          id: 'child-step',
          status: 'queued',
          spec: { uses: 'workflow:workspace:child-workflow', with: { name: 'Ada' } },
        }],
      }],
    };
    const runFromSpec = vi.fn(async (_spec: unknown, _input: unknown) => ({ id: childRunId, status: 'queued' }));
    let queueDrained = false;
    const engine = {
      maxWorkflowDepth: 4,
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return { runId, jobId: 'parent-job' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? parentRun : null; },
      runFromSpec,
      async markStepWaitingChild(...args: unknown[]) { finished.resolve(); return args; },
      async reconcileChildInvocation() {},
      async markJobStarted() {},
      async markStepStarted() { return true; },
      async markJobFailed(_runId: string, _jobId: string, error: Error) { finished.reject(error); },
      getStateStore: vi.fn(() => ({ updateStep: vi.fn(async () => {}) })),
    };
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      workflowService: { get: vi.fn(async () => ({ input: {
        name: 'child-workflow', version: '1.0.0', on: { manual: true }, jobs: { main: { runsOn: 'local', steps: [] } },
      } })) } as unknown as import('@kb-labs/workflow-engine').WorkflowService,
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
    await finished.promise;
    await worker.stop();
    await startPromise;

    expect(runFromSpec).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      metadata: expect.objectContaining({ workflowId: 'child-workflow' }),
    }));
  });

  // case: S-329.6
  it('passes the persisted parent workspace and edits to an invoked child workflow', async () => {
    const runId = 'parent-workspace-run';
    const childRunId = 'child-workspace-run';
    const rootPath = await mkdtemp(path.join(tmpdir(), 'workflow-parent-child-workspace-'));
    const completion = createDeferred<void>();
    const parentRun = {
      id: runId,
      name: 'parent-workflow',
      version: '1.0.0',
      tenantId: 'default',
      env: {},
      metadata: { workflowId: 'parent-workflow', target: { sourceRef: 'HEAD' } },
      trigger: { type: 'manual', actor: 'tester' },
      jobs: [{
        id: 'parent-job',
        jobName: 'main',
        status: 'queued',
        attempt: 0,
        steps: [
          { id: 'edit-step', status: 'queued', spec: { name: 'Edit', uses: 'plugin:test/edit' } },
          { id: 'child-step', status: 'queued', spec: { name: 'Child', uses: 'workflow:workspace:child-workflow' } },
        ],
      }],
    } as unknown as WorkflowRun;
    let storedRun = structuredClone(parentRun);
    let queueDrained = false;
    const materialize = vi.fn(async () => ({
      workspaceId: 'wt_parent',
      provider: 'test',
      status: 'ready' as const,
      rootPath,
      createdAt: '',
      updatedAt: '',
      metadata: { baseCommit: 'a'.repeat(40) },
    }));
    const runFromSpec = vi.fn(async (_spec: unknown, input: { metadata: Record<string, unknown> }) => {
      const binding = input.metadata.executionWorkspace as { rootPath?: string } | undefined;
      expect(binding?.rootPath).toBe(rootPath);
      expect(await readFile(path.join(rootPath, 'parent-change.txt'), 'utf8')).toBe('prepared for child');
      expect(input.metadata.workspaceOwnerRunId).toBe(runId);
      return { id: childRunId, status: 'queued' };
    });
    const engine = {
      maxWorkflowDepth: 4,
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { id: 'parent-queue', runId, jobId: 'parent-job', priority: 'normal', enqueuedAt: '', availableAt: 0, jobName: 'main' };
      },
      async getRun(requestedRunId: string) {
        return requestedRunId === runId ? structuredClone(storedRun) : null;
      },
      async runFromSpec(...args: Parameters<typeof runFromSpec>) { return runFromSpec(...args); },
      async markStepWaitingChild() { completion.resolve(); },
      async reconcileChildInvocation() {},
      async markJobStarted() {},
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markJobFailed(_requestedRunId: string, _jobId: string, error: Error) { completion.reject(error); },
      getStateStore: vi.fn(() => ({
        async updateRunIfRetrying(requestedRunId: string, update: (draft: WorkflowRun) => boolean) {
          if (requestedRunId !== runId) { return null; }
          const draft = structuredClone(storedRun);
          if (!update(draft)) { return null; }
          storedRun = draft;
          return draft;
        },
        async updateRun(requestedRunId: string, update: (draft: WorkflowRun) => void) {
          if (requestedRunId === runId) {
            const draft = structuredClone(storedRun);
            update(draft);
            storedRun = draft;
          }
        },
        updateStep: vi.fn(async () => null),
      })),
    };
    const provider = {
      getCapabilities: () => ({ supportsSourceRef: true }),
      resolveSourceRef: vi.fn(async () => 'a'.repeat(40)),
      materialize,
      release: vi.fn(),
    };
    mockRunnerExecute.mockImplementation(async (input: { context: { env: Record<string, string> } }) => {
      await writeFile(path.join(input.context.env.KB_WORKSPACE_ROOT!, 'parent-change.txt'), 'prepared for child');
      return { status: 'success', outputs: {} };
    });
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      workflowService: { get: vi.fn(async () => ({ input: {
        name: 'child-workflow', version: '1.0.0', on: { manual: true }, jobs: { main: { runsOn: 'local', steps: [] } },
      } })) } as unknown as import('@kb-labs/workflow-engine').WorkflowService,
      cliApi: {} as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: '/tmp/test-workspace',
      projectRoot: rootPath,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(provider),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();
    await Promise.race([
      completion.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    expect(materialize).toHaveBeenCalledOnce();
    expect(runFromSpec).toHaveBeenCalledOnce();
  });

  // case: S-329.5
  it('passes target hint from workflow spec to runner', async () => {
    const runId = `run-target-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      metadata: {
        target: { namespace: 'custom-ns', environmentId: 'pre-provisioned-env', sourceRef: 'workflow-ref' },
      },
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued',
        attempt: 0,
        target: { sourceRef: 'job-ref' },
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: { uses: 'plugin:test/handler' },
        }],
      }],
    };

    const completion = createDeferred<void>();

    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) { return id === runId ? run : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() {
        run.jobs[0]!.status = 'success';
        completion.resolve();
      },
      async markJobFailed(_r: string, _j: string, error: Error) { completion.reject(error); },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: vi.fn(() => ({ updateRunIfRetrying: vi.fn(async () => null) })),
    };

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue({
          getCapabilities: () => ({ supportsSourceRef: true }),
          resolveSourceRef: vi.fn(async () => 'a'.repeat(40)),
          materialize: vi.fn(async () => ({ workspaceId: 'wt-test', provider: 'test', status: 'ready', rootPath: '/tmp/test-wt', createdAt: '', updatedAt: '', metadata: { baseCommit: 'a'.repeat(40) } })),
          release: vi.fn(),
        }),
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
    // sourceRef-only job targets affect workspace checkout while retaining the
    // workflow's namespace/environment routing target.
    const call = mockRunnerExecute.mock.calls[0]?.[0];
    expect(call.target).toEqual({ namespace: 'custom-ns', environmentId: 'pre-provisioned-env' });
  });

  it('worker does not call any adapters directly', async () => {
    const runId = `run-no-adapters-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      env: {},
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'job',
        status: 'queued',
        attempt: 0,
        steps: [],
      }],
    };

    const completion = createDeferred<void>();

    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) { return id === runId ? run : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { run.jobs[0]!.status = 'success'; completion.resolve(); },
      async markJobFailed(_r: string, _j: string, error: Error) { completion.reject(error); },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
    };

    const logger = mockLogger();

    // Platform has getAdapter returning undefined — worker should handle it gracefully
    const executionBackendFixture = createWorkflowExecutionBackendFixture();
    const platformObj = {
      executionBackend: executionBackendFixture.backend,
      hasExecutionBackend: true,
      getAdapter: vi.fn().mockReturnValue(undefined),
    };

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test',
      platform: platformObj,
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
    // getAdapter is called to check for a workspace provider, but since it returns
    // undefined no materialization happens — execution backend is NOT bypassed.
    expect(executionBackendFixture.execute).not.toHaveBeenCalled(); // no steps to execute
  });

  // case: S-329.5
  it('emits structured diagnostic log when workspace provisioning fails', async () => {
    const runId = `run-ws-fail-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      env: {},
      metadata: { target: { sourceRef: 'workflow-ref' } },
      jobs: [{
        id: jobId,
        jobName: 'job',
        status: 'queued',
        attempt: 0,
        target: { sourceRef: 'job-ref' },
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: { uses: 'plugin:test/handler' },
        }],
      }],
    };

    const completion = createDeferred<void>();
    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {return null;}
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) { return id === runId ? run : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { completion.resolve(); },
      async markJobFailed() { run.jobs[0]!.status = 'failed'; completion.resolve(); },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
    };

    const logger = mockLogger();

    const failingWsProvider = {
      getCapabilities: () => ({ supportsSourceRef: true }),
      resolveSourceRef: vi.fn(async () => 'b'.repeat(40)),
      materialize: vi.fn().mockRejectedValue(new Error('ETIMEDOUT: connection timed out')),
      release: vi.fn(),
    };

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(failingWsProvider),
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

    expect(logger.error).toHaveBeenCalledWith(
      'Workspace provisioning failed',
      expect.any(Error),
      expect.objectContaining({
        diagnosticEvent: 'workflow.workspace.provision',
        reasonCode: 'workspace_provision_timeout',
        serviceId: 'workflow',
      }),
    );
    expect(failingWsProvider.materialize).toHaveBeenCalledWith(expect.objectContaining({
      sourceRef: 'b'.repeat(40),
    }));
  });

  it('buildShellSafeCommand: builtin:shell step receives env-var references, not raw substituted values', async () => {
    // Regression: issue/PR titles may contain backticks or $() which would be
    // executed if substituted raw into the shell script. buildShellSafeCommand
    // must inject values as _WF_* env vars so shell expansion is safe.
    const runId = `run-shell-safe-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const dangerousTitle = 'Add `kb cancel` command $(whoami)';
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      inputs: { title: dangerousTitle },
      metadata: {},
      trigger: { type: 'manual' },
      jobs: [{
        id: jobId,
        jobName: 'shell-safe-job',
        status: 'queued',
        attempt: 0,
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: {
            uses: 'builtin:shell',
            with: { command: 'echo "${{ inputs.title }}"' },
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

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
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
    const call = mockRunnerExecute.mock.calls[0]?.[0];

    // Command must use ${_WF_...} reference, NOT the raw dangerous value.
    expect(call.spec.with.command).not.toContain(dangerousTitle);
    expect(call.spec.with.command).not.toContain('${{');
    expect(call.spec.with.command).toContain('${_WF_');

    // Dangerous value injected safely via env var.
    const envVars = call.spec.with.env as Record<string, string>;
    const injectedKey = Object.keys(envVars).find((k) => k.startsWith('_WF_'));
    expect(injectedKey).toBeDefined();
    expect(envVars[injectedKey!]).toBe(dangerousTitle);
  });

  it('BUG-001: with.env object input coerced to JSON string, not [object Object]', async () => {
    // Regression: when a step uses `with: { env: { KEY: '${{ inputs.payload }}' } }`
    // and inputs.payload is an object, worker.ts must apply coerceToString so the
    // env var receives valid JSON — not the string "[object Object]".
    // This is the secondary path distinct from buildShellSafeCommand's _WF_* vars.
    const runId = `run-env-coerce-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const invoicePayload = { vendor: 'Acme Corp', amount: 15000, currency: 'USD' };
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      inputs: { invoice_payload: invoicePayload },
      metadata: {},
      trigger: { type: 'manual' },
      jobs: [{
        id: jobId,
        jobName: 'env-coerce-job',
        status: 'queued',
        attempt: 0,
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: {
            uses: 'builtin:shell',
            with: {
              command: 'jq --argjson payload "${KB_INVOICE_PAYLOAD}" .',
              env: { KB_INVOICE_PAYLOAD: '${{ inputs.invoice_payload }}' },
            },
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

    const logger = mockLogger();
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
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
    const call = mockRunnerExecute.mock.calls[0]?.[0];
    const envVars = call.spec.with.env as Record<string, string>;

    // Must be valid JSON — not "[object Object]"
    expect(envVars['KB_INVOICE_PAYLOAD']).toBe(JSON.stringify(invoicePayload));
    expect(envVars['KB_INVOICE_PAYLOAD']).not.toContain('[object Object]');
    // Must be parseable by jq (i.e., valid JSON string)
    expect(() => JSON.parse(envVars['KB_INVOICE_PAYLOAD']!)).not.toThrow();
  });

  it('debugMode emits verbose [debug] logs for expr context and interpolation', async () => {
    const runId = `run-debug-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      env: { MY_VAR: 'hello' },
      inputs: { issueNumber: '42' },
      metadata: {},
      trigger: { type: 'manual' },
      jobs: [{
        id: jobId,
        jobName: 'debug-job',
        status: 'queued',
        attempt: 0,
        steps: [{
          id: 'step-1',
          status: 'queued',
          spec: { uses: 'plugin:test/handler', with: { number: '${{ inputs.issueNumber }}' } },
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
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: vi.fn(() => ({ updateStep: vi.fn(async () => {}) })),
    };

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-workspace',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
      debugMode: true,
    });

    const startPromise = worker.start();
    await Promise.race([
      completion.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    // debugMode must emit expression context log
    const infoMessages = logger.messages.filter(e => e.level === 'info').map(e => e.msg);
    expect(infoMessages.some(m => m === '[debug] Expression context for step')).toBe(true);

    // debugMode must emit raw-vs-resolved interpolation log
    expect(infoMessages.some(m => m === '[debug] Step input interpolation')).toBe(true);

    // debugMode must emit outputs log
    expect(infoMessages.some(m => m === '[debug] Step outputs')).toBe(true);
  });

  it('does not execute steps after approval when run is cancelled — regression for merge-without-approval bug', async () => {
    // Original regression: when a run was cancelled while a builtin:approval step
    // was waiting, the in-process polling loop (`waitForApproval`) returned 'done'
    // instead of 'interrupted' because it only checked step status (which the
    // engine set to 'success' on cancel), not run status — the pipeline continued
    // past the approval gate and executed Merge PR without human approval.
    //
    // `waitForApproval` no longer exists: the worker now parks the step and
    // returns immediately (releasing the worker slot) instead of polling — see
    // worker.ts's builtin:approval branch. This test now verifies a stronger
    // guarantee than before: the worker doesn't just check the right field, it
    // never looks at run/step state again at all once parked, so nothing the
    // mocked `getRun()` returns afterward (however it's shaped) can cause the
    // action step to run. Re-queuing a parked-but-cancelled job is guarded
    // separately, at `engine.resolveApproval`.
    const runId = `run-cancel-approval-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;

    const approvalStep = {
      id: 'step-approval',
      status: 'queued',
      spec: { id: 'approval', uses: 'builtin:approval', with: { message: 'Approve?' } },
    };
    const actionStep = {
      id: 'step-action',
      status: 'queued',
      spec: { uses: 'plugin:test/handler', with: {} },
    };

    const run = {
      id: runId,
      tenantId: 'default',
      status: 'running',
      env: {},
      metadata: {},
      trigger: { type: 'manual' },
      inputs: {},
      jobs: [{
        id: jobId,
        jobName: 'job',
        status: 'queued',
        attempt: 0,
        steps: [approvalStep, actionStep],
      }],
    };

    let markStepWaitingApprovalCalled = false;
    const completion = createDeferred<void>();

    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) {
        if (id !== runId) { return null; }
        if (markStepWaitingApprovalCalled) {
          // Simulate what the engine does on cancel: run.status='cancelled' AND
          // the waiting approval step gets marked 'success' to finalize state.
          // This is the exact condition that caused waitForApproval to return 'done'
          // as if a human had approved — the bug we are fixing.
          return {
            ...run,
            status: 'cancelled',
            jobs: [{ ...run.jobs[0]!, steps: [{ ...approvalStep, status: 'success' }, actionStep] }],
          };
        }
        return run;
      },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() {
        run.jobs[0]!.status = 'success';
        completion.resolve();
      },
      async markJobFailed(_r: string, _j: string, err: Error) {
        completion.reject(err);
      },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      async markStepWaitingApproval() {
        markStepWaitingApprovalCalled = true;
        approvalStep.status = 'waiting_approval';
      },
      getStateStore: vi.fn(() => ({
        updateStep: vi.fn(async () => {}),
      })),
    };

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-approval-cancel',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();

    // No polling to wait out anymore — the worker parks and returns almost
    // immediately. A short tick is enough for the job promise to settle.
    await new Promise(resolve => setTimeout(resolve, 200));

    await worker.stop();
    await startPromise;

    // CRITICAL: the action step after a cancelled approval must NEVER execute.
    // Before the fix this assertion failed — the worker continued as if approved.
    expect(mockRunnerExecute).not.toHaveBeenCalled();

    // Job must not have completed successfully (was interrupted, not approved)
    expect(run.jobs[0]!.status).not.toBe('success');
  });

  it('regression: aborts in-process execution when the job is marked terminal by ' +
    'something else between steps, instead of continuing and re-finalizing it. ' +
    'Before the fix, the step loop only re-checked run.status === "cancelled" on ' +
    'each iteration — never job.status. A job marked \'failed\' by a concurrent ' +
    'writer (another daemon instance\'s cleanupStaleRuns, a racing markJobFailed) ' +
    'would still have its remaining steps executed by this in-process loop, and ' +
    'the loop would then call markJobCompleted/markJobFailed on an already-' +
    'terminal job — this is the "job failed but still executing" bug.', async () => {
    const runId = `run-terminal-mid-loop-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;
    const run = {
      id: runId,
      tenantId: 'default',
      status: 'running',
      env: {},
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued',
        attempt: 0,
        steps: [
          { id: 'step-1', status: 'queued', spec: { uses: 'plugin:test/handler', with: {} } },
          { id: 'step-2', status: 'queued', spec: { uses: 'plugin:test/handler', with: {} } },
        ],
      }],
    };

    let step1Executed = false;
    mockRunnerExecute.mockImplementation(async () => {
      if (!step1Executed) {
        step1Executed = true;
        // Simulate a concurrent writer marking this job failed while step-1
        // is executing — e.g. another daemon instance's cleanupStaleRuns, or
        // a racing markJobFailed call for an unrelated reason.
        run.jobs[0]!.status = 'failed';
      }
      return { status: 'success', outputs: {} };
    });

    let queueDrained = false;
    let markJobCompletedCalled = false;
    let markJobFailedCalled = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) {
        return id === runId ? run : null;
      },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markStepStarted(_r: string, _j: string, stepId: string) {
        const s = run.jobs[0]!.steps.find((x) => x.id === stepId);
        if (s) { s.status = 'running'; }
        return true;
      },
      async markStepCompleted(_r: string, _j: string, stepId: string) {
        const s = run.jobs[0]!.steps.find((x) => x.id === stepId);
        if (s) { s.status = 'success'; }
      },
      async markStepFailed() {},
      async markJobInterrupted() {},
      async markJobCompleted() { markJobCompletedCalled = true; },
      async markJobFailed() { markJobFailedCalled = true; },
      getStateStore: vi.fn(() => ({
        updateStep: vi.fn(async () => {}),
      })),
    };

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-terminal-mid-loop',
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });

    const startPromise = worker.start();
    await new Promise(resolve => setTimeout(resolve, 300));
    await worker.stop();
    await startPromise;

    // step-2 must never have run.
    expect(mockRunnerExecute).toHaveBeenCalledTimes(1);
    // Neither terminal-marking method fires again on a job already terminal.
    expect(markJobCompletedCalled).toBe(false);
    expect(markJobFailedCalled).toBe(false);
    expect(run.jobs[0]!.status).toBe('failed');
  });

  it('WF-003: cancel during step execution calls markJobInterrupted, not markJobCompleted', async () => {
    // Regression: when a run is cancelled while steps are executing, the worker
    // detected the cancellation and broke out of the loop — but then called
    // markJobCompleted unconditionally. This caused the run to finish as SUCCESS
    // instead of staying CANCELLED.
    //
    // Fix: track wasCancelled flag in the step loop; call markJobInterrupted on
    // cancel path, markJobCompleted only when the loop finished without cancellation.
    const runId = `run-cancel-wf003-${Date.now().toString(36)}`;
    const jobId = `${runId}:job`;

    const run = {
      id: runId,
      tenantId: 'default',
      status: 'running',
      env: {},
      metadata: {},
      trigger: { type: 'manual' },
      inputs: {},
      jobs: [{
        id: jobId,
        jobName: 'job',
        status: 'queued',
        attempt: 0,
        steps: [
          {
            id: 'step-1',
            status: 'queued',
            spec: { uses: 'plugin:test/handler', with: {} },
          },
          {
            id: 'step-2',
            status: 'queued',
            spec: { uses: 'plugin:test/handler', with: {} },
          },
        ],
      }],
    };

    // After step-1 runs, the run becomes cancelled (simulates user calling cancelRun)
    let step1Executed = false;
    mockRunnerExecute.mockImplementation(async () => {
      step1Executed = true;
      // Simulate cancellation happening while step-1 was executing
      run.status = 'cancelled';
      return { status: 'success', outputs: {} };
    });

    const markJobCompletedSpy = vi.fn();
    const markJobInterruptedSpy = vi.fn();
    const completion = createDeferred<void>();

    let queueDrained = false;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { runId, jobId };
      },
      async getRun(id: string) {
        return id === runId ? run : null;
      },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() {
        markJobCompletedSpy();
        run.jobs[0]!.status = 'success';
        completion.resolve();
      },
      async markJobFailed(_r: string, _j: string, err: Error) {
        completion.reject(err);
      },
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {
        markJobInterruptedSpy();
        completion.resolve();
      },
      getStateStore: vi.fn(() => ({
        updateStep: vi.fn(async () => {}),
      })),
    };

    const logger = mockLogger();

    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as unknown as IEntityRegistry,
      logger,
      workspaceRoot: '/tmp/test-wf003',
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
      new Promise((_, reject) => setTimeout(() => reject(new Error('WF-003 completion timeout')), 10_000)),
    ]);
    await worker.stop();
    await startPromise;

    // Step-1 executed, then cancellation was detected before step-2
    expect(step1Executed).toBe(true);
    // Step-2 must NOT execute — cancelled before reaching it
    expect(mockRunnerExecute).toHaveBeenCalledTimes(1);
    // Job must be interrupted (cancelled path), NOT completed (success path)
    expect(markJobInterruptedSpy).toHaveBeenCalledOnce();
    expect(markJobCompletedSpy).not.toHaveBeenCalled();
  });
  // case: S-329.4
  it('runs the explicit workspace patch builtin and records an artifact pointer in step output', async () => {
    const projectRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'workflow-worker-builtin-patch-')));
    const git = (...args: string[]) => execFileSync('git', ['-C', projectRoot, ...args]);
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-qm', 'base');
    const baseCommit = git('rev-parse', 'HEAD').toString().trim();
    const runId = 'run-builtin-patch';
    const workspaceId = 'wt_builtin';
    const config = { initSubmodules: false, installDeps: false, toolDistPaths: [] };
    const original = new WorktreeWorkspaceAdapter(config);
    const { rootPath: worktreeRoot } = await original.materialize({ projectRoot, workspaceId, ownerRunId: runId, sourceRef: 'HEAD' });
    if (!worktreeRoot) {
      throw new Error('Missing fixture worktree');
    }
    const bytes = Buffer.from([0, 1, 128, 255]);
    await writeFile(path.join(worktreeRoot, 'new.bin'), bytes);
    const jobId = `${runId}:job`;
    const stepId = 'save-patch';
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      metadata: { executionWorkspace: { workspaceId, rootPath: worktreeRoot }, workspaceOwnerRunId: runId },
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: [{ id: stepId, name: 'Save patch', status: 'queued' as StepRun['status'], spec: { name: 'Save patch', uses: 'builtin:workspace-patch' } }],
      }],
    } satisfies WorkerRunTestDouble;
    const completion = createDeferred<void>();
    const releaseDone = createDeferred<void>();
    let queueDrained = false;
    const outputs: Record<string, unknown>[] = [];
    // A restarted worker has a fresh adapter and only the run's persisted workspace binding.
    const provider = new WorktreeWorkspaceAdapter(config);
    const release = provider.release.bind(provider);
    vi.spyOn(provider, 'release').mockImplementation(async (id) => { await release(id); releaseDone.resolve(); });
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {
          return null;
        }
        queueDrained = true;
        return { id: `${runId}:queue`, runId, jobId, priority: 'normal', enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'test-job' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? run as unknown as WorkflowRun : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { run.jobs[0]!.status = 'success'; completion.resolve(); return { ancillaryFailures: [] }; },
      async markJobFailed(_r: string, _j: string, error: Error) { completion.reject(error); return { ancillaryFailures: [] }; },
      async markStepStarted() { return true; },
      async markStepCompleted(_r: string, _j: string, _s: string, stepOutputs?: Record<string, unknown>) {
        if (stepOutputs) {
          outputs.push(stepOutputs);
        }
      },
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: () => ({ updateStep: vi.fn(async () => null), updateRun: vi.fn(async () => null) }),
    } satisfies PatchWorkerEngineFixture;
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: projectRoot,
      projectRoot,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(provider),
      },
      concurrency: 1,
    });
    try {
      const startPromise = worker.start();
      await Promise.race([completion.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000))]);
      await Promise.race([releaseDone.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('workspace release timeout')), 10_000))]);
      await worker.stop();
      await startPromise;
      expect(mockRunnerExecute).not.toHaveBeenCalled();
      const patch = await readFile(path.join(projectRoot, String(outputs[0]?.artifactKey)));
      expect(outputs[0]).toMatchObject({
        status: 'captured', baseCommit, changedFiles: ['new.bin'], sizeBytes: patch.length,
        sha256: createHash('sha256').update(patch).digest('hex'),
      });
      const checkout = path.join(projectRoot, 'apply-checkout');
      execFileSync('git', ['clone', '-q', projectRoot, checkout]);
      execFileSync('git', ['-C', checkout, 'apply'], { input: patch });
      expect(await readFile(path.join(checkout, 'new.bin'))).toEqual(bytes);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  // case: S-329.2
  it.each([
    {
      outcome: 'failure',
      error: { code: 'KB_QA_FAILED', message: 'test task failed', hint: 'Inspect the failing test output.' },
    },
    {
      outcome: 'timeout',
      error: { code: 'KB_RUNTIME_TIMEOUT', message: 'QA test task timed out', hint: 'Increase the QA step timeout or fix the slow task.' },
    },
  ])('keeps the agent patch artifact when QA ends in $outcome with its original error', async ({ error }) => {
    const projectRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'workflow-worker-patch-before-qa-')));
    const git = (...args: string[]) => execFileSync('git', ['-C', projectRoot, ...args]);
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-qm', 'base');
    const runId = 'run-agent-patch-before-qa';
    const workspaceId = 'wt_agent_patch_before_qa';
    const config = { initSubmodules: false, installDeps: false, toolDistPaths: [] };
    const original = new WorktreeWorkspaceAdapter(config);
    const { rootPath: worktreeRoot } = await original.materialize({ projectRoot, workspaceId, ownerRunId: runId, sourceRef: 'HEAD' });
    if (!worktreeRoot) {
      throw new Error('Missing fixture worktree');
    }

    const examplePath = path.resolve(process.cwd(), '../examples/native-agent-qa-dogfood.yml');
    const example = WorkflowSpecSchema.parse(parse(await readFile(examplePath, 'utf8')));
    const dogfoodJob = example.jobs.dogfood;
    if (!dogfoodJob) {
      throw new Error('Missing dogfood job in the native agent QA example');
    }
    const exampleSteps = dogfoodJob.steps;
    const patchIndex = exampleSteps.findIndex((step) => step.uses === 'builtin:workspace-patch');
    const qaIndex = exampleSteps.findIndex((step) => step.id === 'qa');
    expect(patchIndex).toBeGreaterThan(-1);
    expect(patchIndex).toBeLessThan(qaIndex);

    const jobId = `${runId}:job`;
    const run: WorkerRunTestDouble = {
      id: runId,
      tenantId: 'default',
      env: {},
      inputs: { task: 'write one file', run_review: false },
      metadata: { executionWorkspace: { workspaceId, rootPath: worktreeRoot }, workspaceOwnerRunId: runId },
      jobs: [{
        id: jobId,
        jobName: 'dogfood',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: exampleSteps.map((spec, index) => ({
          id: `${jobId}:${index}`,
          name: spec.name,
          status: 'queued' as StepRun['status'],
          spec: spec as unknown as StepSpec,
        })),
      }],
    };
    const completion = createDeferred<Error | undefined>();
    const outputs = new Map<string, Record<string, unknown>>();
    const provider = new WorktreeWorkspaceAdapter(config);
    const release = vi.spyOn(provider, 'release');
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if ((run as { dequeued?: boolean }).dequeued) {
          return null;
        }
        (run as { dequeued?: boolean }).dequeued = true;
        return { id: `${runId}:queue`, runId, jobId, priority: 'normal', enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'dogfood' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? run as unknown as WorkflowRun : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { run.jobs[0]!.status = 'success'; completion.resolve(undefined); return { ancillaryFailures: [] }; },
      async markJobFailed(_r: string, _j: string, failure: Error) { run.jobs[0]!.status = 'failed'; completion.resolve(failure); return { ancillaryFailures: [] }; },
      async markStepStarted(_r: string, _j: string, stepId: string) {
        const step = run.jobs[0]!.steps.find((candidate) => candidate.id === stepId);
        if (step) {
          step.status = 'running';
        }
        return true;
      },
      async markStepCompleted(_r: string, _j: string, stepId: string, stepOutputs?: Record<string, unknown>) {
        const step = run.jobs[0]!.steps.find((candidate) => candidate.id === stepId);
        if (step) {
          step.status = 'success';
          step.outputs = stepOutputs;
          if (step.spec.id && stepOutputs) {
            outputs.set(step.spec.id, stepOutputs);
          }
        }
      },
      async markStepFailed(_r: string, _j: string, stepId: string, failure: Error, stepOutputs?: Record<string, unknown>) {
        const step = run.jobs[0]!.steps.find((candidate) => candidate.id === stepId);
        if (step) {
          step.status = 'failed';
          step.error = { message: failure.message, code: (failure as Error & { code?: string }).code };
          step.outputs = stepOutputs;
        }
      },
      async markJobInterrupted() {},
      getStateStore: () => ({ updateStep: vi.fn(async () => null), updateRun: vi.fn(async () => null) }),
    } satisfies PatchWorkerEngineFixture;
    mockRunnerExecute.mockImplementation(async (request: { spec: StepSpec }) => {
      const workspace = String(request.spec.with?.['env'] && (request.spec.with['env'] as Record<string, unknown>)['KB_WORKSPACE_ROOT'] || worktreeRoot);
      if (request.spec.uses === 'command:agent run') {
        await writeFile(path.join(workspace, 'agent-change.ts'), 'export const agentChange = true;\n');
        return { status: 'success', outputs: { result: 'implemented' } };
      }
      if (request.spec.uses === 'command:qa run') {
        // Model a project QA task that writes files after the agent snapshot.
        await writeFile(path.join(workspace, 'qa-generated.txt'), 'not part of the agent patch\n');
        return { status: 'failed', error };
      }
      throw new Error(`Unexpected command step: ${request.spec.uses}`);
    });
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: projectRoot,
      projectRoot,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(provider),
      },
      concurrency: 1,
    });
    try {
      const startPromise = worker.start();
      const jobError = await Promise.race([
        completion.promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000)),
      ]);
      await worker.stop();
      await startPromise;

      expect(jobError).toMatchObject({ message: error.message, code: error.code });
      expect(run.jobs[0]!.status).toBe('failed');
      expect(run.jobs[0]!.steps.find((step) => step.spec.id === 'qa')?.status).toBe('failed');
      expect(run.jobs[0]!.steps.find((step) => step.spec.id === 'patch')?.status).toBe('success');
      const patch = await readFile(path.join(projectRoot, String(outputs.get('patch')?.artifactKey)), 'utf8');
      expect(patch).toContain('agent-change.ts');
      expect(patch).not.toContain('qa-generated.txt');
      expect(release).not.toHaveBeenCalled();
      expect(await stat(worktreeRoot).then((value) => value.isDirectory())).toBe(true);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  // case: S-329.4
  it('keeps the task worktree when workspace patch export fails', async () => {
    const projectRoot = await mkdtemp(path.join(tmpdir(), 'workflow-worker-builtin-patch-failure-'));
    const worktreeRoot = path.join(projectRoot, '.worktrees', 'wt_builtin_failure');
    await mkdir(worktreeRoot, { recursive: true });
    const runId = 'run-builtin-patch-failure';
    const jobId = `${runId}:job`;
    const completion = createDeferred<void>();
    const release = vi.fn(async () => {});
    const markJobFailed = vi.fn(async () => { completion.resolve(); return { ancillaryFailures: [] }; });
    let queueDrained = false;
    const run = {
      id: runId,
      tenantId: 'default',
      env: {},
      metadata: {},
      jobs: [{
        id: jobId,
        jobName: 'test-job',
        status: 'queued' as JobRun['status'],
        attempt: 0,
        steps: [{ id: 'save-patch', name: 'Save patch', status: 'queued' as StepRun['status'], spec: { name: 'Save patch', uses: 'builtin:workspace-patch' } }],
      }],
    } satisfies WorkerRunTestDouble;
    const provider = {
      async materialize() { return { workspaceId: 'wt_builtin_failure', provider: 'worktree', status: 'ready', rootPath: worktreeRoot, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }; },
      async exportPatch() { throw new Error('private Git failure detail'); },
      release,
    };
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) {
          return null;
        }
        queueDrained = true;
        return { id: `${runId}:queue`, runId, jobId, priority: 'normal', enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'test-job' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? run as unknown as WorkflowRun : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { completion.resolve(); return { ancillaryFailures: [] }; },
      markJobFailed,
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed(_r: string, _j: string, _s: string, error: Error) {
        expect(error.message).toBe('The task worktree patch could not be exported or stored.');
        expect(error.message).not.toContain('private Git failure detail');
      },
      async markJobInterrupted() {},
      getStateStore: () => ({ updateStep: vi.fn(async () => null), updateRun: vi.fn(async () => null) }),
    } satisfies PatchWorkerEngineFixture;
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: projectRoot,
      projectRoot,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(provider),
      },
      concurrency: 1,
    });
    try {
      const startPromise = worker.start();
      await Promise.race([completion.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000))]);
      await worker.stop();
      await startPromise;
      expect(markJobFailed).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
      expect((await stat(worktreeRoot)).isDirectory()).toBe(true);
      await expect(stat(path.join(projectRoot, '.kb/run-artifacts'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  // case: S-028.3
  it('retries markJobFailed with backoff on transient errors before succeeding', async () => {
    const projectRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'kb-worker-mark-retry-')));
    const runId = 'run-mark-retry';
    const jobId = 'job-mark-retry';
    let queueDrained = false;
    const completion = createDeferred<void>();
    const markJobFailed = vi.fn()
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
      .mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'))
      .mockImplementationOnce(async () => { completion.resolve(); });
    mockRunnerExecute.mockResolvedValue({ status: 'failed', error: { message: 'boom' } });
    const run = {
      id: runId,
      workflowId: 'wf-mark-retry',
      projectId: 'prj_0000000000000001',
      status: 'running',
      env: {},
      createdAt: new Date().toISOString(),
      jobs: [{
        id: jobId,
        runId,
        jobName: 'test-job',
        status: 'queued',
        steps: [{ id: 'step-1', name: 'Step 1', status: 'queued', spec: { id: 's1', name: 'Step 1', uses: 'test/step' } }],
      }],
    } satisfies WorkerRunTestDouble;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { id: `${runId}:queue`, runId, jobId, priority: 'normal', enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'test-job' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? run as unknown as WorkflowRun : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { completion.resolve(); return { ancillaryFailures: [] }; },
      markJobFailed,
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: () => ({ updateStep: vi.fn(async () => null), updateRun: vi.fn(async () => null) }),
    } satisfies PatchWorkerEngineFixture;
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger: mockLogger(),
      workspaceRoot: projectRoot,
      projectRoot,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });
    try {
      const startPromise = worker.start();
      await Promise.race([completion.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('worker completion timeout')), 10_000))]);
      await worker.stop();
      await startPromise;
      expect(markJobFailed).toHaveBeenCalledTimes(3);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  // case: S-028.3
  it('logs a critical diagnostic with runId and jobId if all markJobFailed retries fail', async () => {
    const projectRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'kb-worker-mark-exhaust-')));
    const runId = 'run-mark-exhaust';
    const jobId = 'job-mark-exhaust';
    let queueDrained = false;
    const exhausted = createDeferred<void>();
    const markJobFailed = vi.fn().mockImplementation(async () => {
      if (markJobFailed.mock.calls.length === 3) {
        setTimeout(() => exhausted.resolve(), 20);
      }
      throw new Error('SQLITE_IOERR');
    });
    const logger = mockLogger();
    const errorSpy = vi.spyOn(logger, 'error');
    mockRunnerExecute.mockResolvedValue({ status: 'failed', error: { message: 'boom' } });
    const run = {
      id: runId,
      workflowId: 'wf-mark-exhaust',
      projectId: 'prj_0000000000000001',
      status: 'running',
      env: {},
      createdAt: new Date().toISOString(),
      jobs: [{
        id: jobId,
        runId,
        jobName: 'test-job',
        status: 'queued',
        steps: [{ id: 'step-1', name: 'Step 1', status: 'queued', spec: { id: 's1', name: 'Step 1', uses: 'test/step' } }],
      }],
    } satisfies WorkerRunTestDouble;
    const engine = {
      async parkAtActivityBoundary() { return false; },
      async nextJob() {
        if (queueDrained) { return null; }
        queueDrained = true;
        return { id: `${runId}:queue`, runId, jobId, priority: 'normal', enqueuedAt: new Date().toISOString(), availableAt: Date.now(), jobName: 'test-job' };
      },
      async getRun(requestedRunId: string) { return requestedRunId === runId ? run as unknown as WorkflowRun : null; },
      async markJobStarted() { run.jobs[0]!.status = 'running'; },
      async markJobCompleted() { return { ancillaryFailures: [] }; },
      markJobFailed,
      async markStepStarted() { return true; },
      async markStepCompleted() {},
      async markStepFailed() {},
      async markJobInterrupted() {},
      getStateStore: () => ({ updateStep: vi.fn(async () => null), updateRun: vi.fn(async () => null) }),
    } satisfies PatchWorkerEngineFixture;
    const worker = await createWorkflowWorker({
      projectId: 'prj_0000000000000001',
      engine: engine as unknown as WorkflowEngine,
      secretProvider: new EnvSecretProvider(),
      cliApi: {} as IEntityRegistry,
      logger,
      workspaceRoot: projectRoot,
      projectRoot,
      platform: {
        executionBackend: createWorkflowExecutionBackendFixture().backend,
        hasExecutionBackend: true,
        getAdapter: vi.fn().mockReturnValue(undefined),
      },
      concurrency: 1,
    });
    try {
      const startPromise = worker.start();
      await Promise.race([exhausted.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('worker exhaustion timeout')), 10_000))]);
      await worker.stop();
      await startPromise;
      expect(markJobFailed).toHaveBeenCalledTimes(3);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('CRITICAL'),
        expect.any(Error),
        expect.objectContaining({ runId, jobId, attempts: 3 }),
      );
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

});
