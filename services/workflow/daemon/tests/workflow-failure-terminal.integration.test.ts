import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openCatalog } from '@kb-labs/core-registry';
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { FaultInjectingCache } from '@kb-labs/shared-testing';
import { mockLogger } from '@kb-labs/shared-testing';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import type { ClassifiedFailure } from '@kb-labs/core-contracts';
import { PlatformContainer } from '@kb-labs/core-runtime';
import { createDefaultProcessExecutor } from '@kb-labs/plugin-runtime';
import { isTerminal } from '@kb-labs/workflow-constants';
import { EnvSecretProvider, WorkflowEngine, workflowDeadLetterCacheKey, workflowProjectCacheKey, workflowRunRecordPath } from '@kb-labs/workflow-engine';
import { createExecutionBackend, createNormalizedExecutionBackend } from '@kb-labs/plugin-execution-factory/construct';
import { createWorkflowWorker } from '../src/worker.js';
import { WorkflowHostService } from '../src/host/workflow-host-service.js';

describe('live workflow failure terminalization', () => {
  let roots: string[] = [];
  let children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
    }
    await Promise.all(children.map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      child.once('exit', () => resolve());
    })));
    children = [];
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    roots = [];
  });

  const commandFailure = {
    code: 'KB_RUNTIME_COMMAND_FAILED',
    message: 'Structured command failure',
    hint: 'Inspect the command output.',
    diagnostics: [{ code: 'FIXTURE_COMMAND_FAILED', severity: 'error', message: 'A task failed' }],
  };

  // case: S-029.2, S-029.4
  it.each([
    ['handler throws', 'builtin:shell', { command: 'throw-handler' }, 'failed unexpectedly'],
    ['plugin is missing', 'plugin:@kb-labs/missing/handle', {}, 'Plugin not found'],
    ['command is unknown', 'command:missing:command', {}, 'CLI command not found'],
    ['shell exits non-zero', 'builtin:shell', { command: 'exit 23' }, 'shell exited 23'],
    ['handler returns a structured command failure', 'builtin:shell', { command: 'structured-failure' }, commandFailure.message],
  ])('%s reaches failed run and persisted history without restart', async (_kind, uses, input, diagnostic) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-live-failure-'));
    roots.push(workspaceRoot);
    const logger = mockLogger();
    const deadLetter = { key: undefined as string | undefined };
    const projectId = 'prj_0000000000000001';
    const cache = new FaultInjectingCache(new InMemoryCache(), (operation) =>
      operation.name === 'set' && operation.key === deadLetter.key
        ? new Error('dead-letter cache unavailable')
        : undefined,
    );
    const storage = new InMemoryStorage();
    const events = new InMemoryEventBus();
    const engine = new WorkflowEngine({
      projectId, cache, storage, events, logger,
      secretProvider: new EnvSecretProvider(), workspaceRoot,
    });
    const run = await engine.createRun({
      spec: {
        name: 'terminal-failure', version: '1.0.0', on: { manual: true },
        jobs: { failure: { runsOn: 'local', steps: [{ name: 'Fail', uses, with: input }] } },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: 'terminal-failure' },
    });
    const failedJobId = run.jobs[0]!.id;
    deadLetter.key = workflowProjectCacheKey(projectId, workflowDeadLetterCacheKey(run.id, failedJobId));
    const registry = await openCatalog({ platformRoot: workspaceRoot, projectRoot: workspaceRoot }, { resolvePlatformVersion: async () => 'test' });
    let executionCount = 0;
    const backend = createNormalizedExecutionBackend({
      async execute(request) {
        executionCount++;
        if (request.input && typeof request.input === 'object' && 'command' in request.input) {
          if (request.input.command === 'exit 23') {
            return { ok: true as const, data: { exitCode: 23, stderr: 'shell exited 23' }, executionTimeMs: 1 };
          }
          if (request.input.command === 'structured-failure') {
            return {
              ok: true as const,
              data: { ok: false, error: commandFailure, stdout: 'partial report', stderr: 'failure details', exitCode: 23 },
              executionTimeMs: 1,
            };
          }
        }
        throw new Error('handler threw');
      },
      async health() { return { healthy: true, backend: 'in-process' }; },
      async stats() { return { totalExecutions: executionCount, successCount: 0, errorCount: executionCount, avgExecutionTimeMs: 1 }; },
      async shutdown() {},
    }, logger, 'in-process');
    const worker = await createWorkflowWorker({
      engine, secretProvider: new EnvSecretProvider(), cliApi: registry,
      logger,
      platform: { executionBackend: backend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectRoot: workspaceRoot, projectId: 'prj_0000000000000001', concurrency: 1,
    });

    const workerRun = worker.start();
    try {
      await vi.waitFor(async () => {
        const current = await engine.getRun(run.id);
        expect(current?.status).toBe('failed');
      }, { timeout: 3000 });
      const current = await engine.getRun(run.id);
      expect(current?.jobs[0]).toMatchObject({
        status: 'failed', error: { message: expect.stringContaining(diagnostic) },
        steps: [{ status: 'failed', error: { message: expect.stringContaining(diagnostic) } }],
      });
      expect(current?.result).toMatchObject({ status: 'failed', error: { message: expect.stringContaining(diagnostic) } });
      if (diagnostic === commandFailure.message) {
        expect(current?.jobs[0]?.steps[0]).toMatchObject({
          error: commandFailure,
          outputs: { stdout: 'partial report', stderr: 'failure details', exitCode: 23 },
        });
      }
      await expect(engine.listRuns()).resolves.toEqual([expect.objectContaining({ id: run.id, status: 'failed' })]);
    } finally {
      await worker.stop();
      await workerRun;
      await registry.dispose();
    }
  });

  // case: S-008.5
  it('does not release the shell command when identity persistence returns null', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-shell-identity-persistence-'));
    roots.push(workspaceRoot);
    const marker = join(workspaceRoot, 'command-started');
    const logger = mockLogger();
    const projectId = 'prj_0000000000000001';
    const engine = new WorkflowEngine({
      projectId, cache: new InMemoryCache(), storage: new InMemoryStorage(), events: new InMemoryEventBus(),
      logger, secretProvider: new EnvSecretProvider(), workspaceRoot,
    });
    const run = await engine.createRun({
      spec: {
        name: 'identity-persistence', version: '1.0.0', on: { manual: true },
        jobs: { main: { runsOn: 'local', steps: [{
          name: 'Gated shell', uses: 'builtin:shell',
          with: { command: `echo started > '${marker}'; sleep 30` },
        }] } },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: 'identity-persistence' },
    });
    const store = engine.getStateStore();
    const updateRun = store.updateRunIfRetrying.bind(store);
    const targetStep = run.jobs[0]!.steps[0]!;
    let identityPersistenceRejected = false;
    vi.spyOn(store, 'updateRunIfRetrying').mockImplementation(async (runId, mutator) =>
      updateRun(runId, (draft) => {
        const accepted = mutator(draft);
        const step = draft.jobs.find((job) => job.id === run.jobs[0]!.id)
          ?.steps.find((candidate) => candidate.id === targetStep.id);
        if (runId === run.id && step?.processIdentity) {
          identityPersistenceRejected = true;
          return false;
        }
        return accepted;
      }));

    const platform = new PlatformContainer();
    platform.setAdapter('logger', logger);
    platform.setAdapter('processExecutor', createDefaultProcessExecutor(logger));
    const executionBackend = createExecutionBackend({ platform, mode: 'in-process' });
    const registry = await openCatalog({ platformRoot: workspaceRoot, projectRoot: workspaceRoot }, {
      resolvePlatformVersion: async () => 'test',
    });
    const worker = await createWorkflowWorker({
      engine, secretProvider: new EnvSecretProvider(), cliApi: registry, logger,
      platform: { executionBackend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectRoot: workspaceRoot, projectId, concurrency: 1,
    });
    const workerRun = worker.start();
    try {
      await vi.waitFor(async () => expect((await engine.getRun(run.id))?.status).toBe('failed'), { timeout: 5000 });
      expect(identityPersistenceRejected).toBe(true);
      expect(await readFile(marker, 'utf8').catch(() => undefined)).toBeUndefined();
    } finally {
      await worker.stop();
      await workerRun;
      await executionBackend.shutdown();
      await platform.shutdown();
      await registry.dispose();
    }
  });

  // case: S-008.6
  it('stops local shell work before waiting on identity persistence and saves cancellation before returning', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-shell-cancel-during-identity-write-'));
    roots.push(workspaceRoot);
    const marker = join(workspaceRoot, 'command-started');
    const logger = mockLogger();
    const projectId = 'prj_0000000000000001';
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const realWrite = storage.write.bind(storage);
    let releaseIdentityWrite!: () => void;
    const identityWriteGate = new Promise<void>((resolve) => { releaseIdentityWrite = resolve; });
    let observedShellPid: number | undefined;
    let blockedIdentityWrite = false;
    vi.spyOn(storage, 'write').mockImplementation(async (path, data) => {
      const saved = JSON.parse(data.toString('utf8')) as { jobs?: Array<{ steps?: Array<{ processIdentity?: { pid?: number } }> }> };
      const identity = saved.jobs?.flatMap((job) => job.steps ?? []).find((step) => step.processIdentity)?.processIdentity;
      if (!blockedIdentityWrite && identity?.pid) {
        blockedIdentityWrite = true;
        observedShellPid = identity.pid;
        await identityWriteGate;
      }
      await realWrite(path, data);
    });
    const engine = new WorkflowEngine({
      projectId, cache, storage, events: new InMemoryEventBus(), logger,
      secretProvider: new EnvSecretProvider(), workspaceRoot,
    });
    const run = await engine.createRun({
      spec: {
        name: 'identity-write-cancel', version: '1.0.0', on: { manual: true },
        jobs: { main: { runsOn: 'local', steps: [{
          name: 'Gated shell', uses: 'builtin:shell',
          with: { command: `echo started > '${marker}'; sleep 30` },
        }] } },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: 'identity-write-cancel' },
    });
    const platform = new PlatformContainer();
    platform.setAdapter('logger', logger);
    platform.setAdapter('processExecutor', createDefaultProcessExecutor(logger));
    const executionBackend = createExecutionBackend({ platform, mode: 'in-process' });
    const registry = await openCatalog({ platformRoot: workspaceRoot, projectRoot: workspaceRoot }, {
      resolvePlatformVersion: async () => 'test',
    });
    const worker = await createWorkflowWorker({
      engine, secretProvider: new EnvSecretProvider(), cliApi: registry, logger,
      platform: { executionBackend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectRoot: workspaceRoot, projectId, concurrency: 1,
    });
    const hostService = new WorkflowHostService({ engine, jobBroker: {} as never, logger });
    let workerRun: Promise<void> | undefined;
    let cancellation: Promise<unknown> | undefined;
    try {
      workerRun = worker.start();
      await vi.waitFor(() => expect(observedShellPid).toBeGreaterThan(1), { timeout: 5000 });
      const shellPid = observedShellPid!;
      expect(isProcessAlive(shellPid)).toBe(true);

      let cancellationResolved = false;
      cancellation = hostService.cancelRun(run.id).then((result) => {
        cancellationResolved = true;
        return result;
      });
      await vi.waitFor(() => expect(isProcessAlive(shellPid)).toBe(false), { timeout: 1500 });
      expect(await readFile(marker, 'utf8').catch(() => undefined)).toBeUndefined();
      expect(cancellationResolved).toBe(false);

      const durableBeforeRelease = JSON.parse((await storage.read(workflowRunRecordPath(projectId, run.id)))!.toString('utf8'));
      expect(durableBeforeRelease.status).not.toBe('cancelled');

      releaseIdentityWrite();
      await cancellation;
      await expect(engine.getRun(run.id)).resolves.toMatchObject({
        status: 'cancelled',
        jobs: [{ status: 'cancelled', finishedAt: expect.any(String), steps: [{ status: 'cancelled', finishedAt: expect.any(String) }] }],
      });
      const durableAfterRelease = JSON.parse((await storage.read(workflowRunRecordPath(projectId, run.id)))!.toString('utf8'));
      expect(durableAfterRelease.status).toBe('cancelled');
      expect(durableAfterRelease.jobs[0]).toMatchObject({
        status: 'cancelled', finishedAt: expect.any(String),
        steps: [{ status: 'cancelled', finishedAt: expect.any(String) }],
      });
    } finally {
      releaseIdentityWrite();
      await cancellation?.catch(() => undefined);
      await worker.stop();
      await workerRun;
      await executionBackend.shutdown();
      await platform.shutdown();
      await registry.dispose();
    }
  });

  // case: S-008.2, S-008.7
  it('releases a claimed stale queue entry after cancellation and continues replaying unrelated work', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-cancelled-queue-claim-'));
    roots.push(workspaceRoot);
    const firstMarker = join(workspaceRoot, 'next-job-ran');
    const secondMarker = join(workspaceRoot, 'replayed-job-ran');
    const logger = mockLogger();
    const projectId = 'prj_0000000000000001';
    const platform = new PlatformContainer();
    platform.setAdapter('logger', logger);
    platform.setAdapter('processExecutor', createDefaultProcessExecutor(logger));
    const executionBackend = createExecutionBackend({ platform, mode: 'in-process' });
    const engine = new WorkflowEngine({
      projectId, cache: new InMemoryCache(), storage: new InMemoryStorage(), events: new InMemoryEventBus(),
      logger, secretProvider: new EnvSecretProvider(), workspaceRoot,
    });
    const makeRun = (name: string, marker: string) => engine.createRun({
      spec: {
        name, version: '1.0.0', on: { manual: true },
        jobs: { main: { runsOn: 'local', steps: [{ name: 'Write marker', uses: 'builtin:shell', with: {
          command: `echo ran > '${marker}'`,
        } }] } },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: name },
    });
    const cancelledRun = await makeRun('stale-cancelled-queue-entry', join(workspaceRoot, 'must-not-run'));
    const nextRun = await makeRun('unrelated-next-job', firstMarker);
    const replayRun = await makeRun('unrelated-replayed-job', secondMarker);
    const registry = await openCatalog({ platformRoot: workspaceRoot, projectRoot: workspaceRoot }, {
      resolvePlatformVersion: async () => 'test',
    });
    const worker = await createWorkflowWorker({
      engine, secretProvider: new EnvSecretProvider(), cliApi: registry, logger,
      platform: { executionBackend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectRoot: workspaceRoot, projectId, concurrency: 1,
    });
    const originalMarkJobStarted = engine.markJobStarted.bind(engine);
    let releaseClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => { releaseClaim = resolve; });
    let claimObserved!: () => void;
    const claimStarted = new Promise<void>((resolve) => { claimObserved = resolve; });
    let staleStartCalls = 0;
    vi.spyOn(engine, 'markJobStarted').mockImplementation(async (runId, jobId) => {
      if (runId === cancelledRun.id) {
        staleStartCalls++;
        if (staleStartCalls === 1) {
          claimObserved();
          await claimGate;
        }
      }
      return originalMarkJobStarted(runId, jobId);
    });

    let workerRun: Promise<void> | undefined;
    try {
      workerRun = worker.start();
      await claimStarted;
      await engine.cancelRun(cancelledRun.id);
      await engine.getScheduler().enqueueJob(cancelledRun.id, cancelledRun.jobs[0]!, 'normal');
      releaseClaim();

      await vi.waitFor(async () => {
        expect((await engine.getRun(nextRun.id))?.status).toBe('success');
        expect((await engine.getRun(replayRun.id))?.status).toBe('success');
      }, { timeout: 3500, interval: 25 });
      expect(staleStartCalls).toBe(2);
      expect(await readFile(firstMarker, 'utf8')).toContain('ran');
      expect(await readFile(secondMarker, 'utf8')).toContain('ran');
      await expect(engine.getRun(cancelledRun.id)).resolves.toMatchObject({
        status: 'cancelled', jobs: [{ status: 'cancelled', steps: [{ status: 'cancelled' }] }],
      });
    } finally {
      releaseClaim();
      await worker.stop();
      await workerRun;
      await executionBackend.shutdown();
      await platform.shutdown();
      await registry.dispose();
    }
  }, 10000);

  // case: S-243.5
  it.each(['timeout', 'cancel'] as const)('stops a real shell child on %s and terminalizes the run', async (termination) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-live-timeout-'));
    roots.push(workspaceRoot);
    const pidFile = join(workspaceRoot, 'sleep.pid');
    const logger = mockLogger();
    const projectId = 'prj_0000000000000001';
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const events = new InMemoryEventBus();
    const engine = new WorkflowEngine({
      projectId, cache, storage, events, logger,
      secretProvider: new EnvSecretProvider(), workspaceRoot,
    });
    const run = await engine.createRun({
      spec: {
        name: 'terminal-timeout', version: '1.0.0', on: { manual: true },
        jobs: {
          timeout: {
            runsOn: 'local',
            steps: [{
              name: 'Timed shell',
              uses: 'builtin:shell',
              timeoutMs: termination === 'timeout' ? 1500 : 5000,
              with: { command: `sleep 30 & echo $! > '${pidFile}'; wait`, throwOnError: true },
            }],
          },
        },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: 'terminal-timeout' },
    });
    const platform = new PlatformContainer();
    platform.setAdapter('logger', logger);
    platform.setAdapter('processExecutor', createDefaultProcessExecutor(logger));
    const executionBackend = createExecutionBackend({ platform, mode: 'in-process' });
    const registry = await openCatalog({ platformRoot: workspaceRoot, projectRoot: workspaceRoot }, { resolvePlatformVersion: async () => 'test' });
    const worker = await createWorkflowWorker({
      engine, secretProvider: new EnvSecretProvider(), cliApi: registry,
      logger,
      platform: { executionBackend, hasExecutionBackend: true, getAdapter: () => undefined },
      workspaceRoot, projectRoot: workspaceRoot, projectId, concurrency: 1,
    });

    let childPid: number | undefined;
    let workerRun: Promise<void> | undefined;
    try {
      workerRun = worker.start();
      await vi.waitFor(async () => {
        let pidContents: string | undefined;
        try { pidContents = await readFile(pidFile, 'utf8'); }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') { throw error; }
        }
        if (pidContents === undefined) {
          const current = await engine.getRun(run.id);
          if (current?.status === 'failed') {
            throw new Error(`workflow failed before shell child start (${current.status}): ${current.jobs[0]?.steps[0]?.error?.message}`);
          }
          throw new Error('waiting for the real shell child to start');
        }
        childPid = Number(pidContents);
        expect(childPid).toBeGreaterThan(1);
      }, { timeout: 4000 });
      if (termination === 'cancel') {
        expect(isProcessAlive(childPid!)).toBe(true);
        await engine.cancelRun(run.id);
        expect(isProcessAlive(childPid!)).toBe(false);
        await expect(engine.getRun(run.id)).resolves.toMatchObject({
          status: 'cancelled',
          jobs: [{ status: 'cancelled', finishedAt: expect.any(String), steps: [{ status: 'cancelled', finishedAt: expect.any(String) }] }],
        });
        return;
      }
      await vi.waitFor(async () => {
        const current = await engine.getRun(run.id);
        expect(current?.status).toBe('failed');
      }, { timeout: 8000 });

      const current = await engine.getRun(run.id);
      const timeout = createErrorEnvelope('KB_RUNTIME_TIMEOUT', {
        correlationId: run.id,
        details: { timeoutMs: '1500' },
      });
      expect(isTerminal(current!.status, 'run')).toBe(true);
      expect(current?.jobs[0]?.steps[0]?.error).toMatchObject({
        code: timeout.code,
        message: timeout.message,
        hint: timeout.hint,
      });
      expect(current?.result?.error).toMatchObject({
        code: timeout.code,
        message: timeout.message,
        hint: timeout.hint,
      });
      await vi.waitFor(() => {
        expect(() => process.kill(childPid!, 0)).toThrow();
      }, { timeout: 2000 });
    } finally {
      if (childPid) {
        try { process.kill(childPid, 'SIGKILL'); }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') { throw error; }
        }
      }
      await worker.stop();
      await workerRun;
      await executionBackend.shutdown();
      await platform.shutdown();
      await registry.dispose();
    }
  }, 15000);

  // case: S-027.6
  it('detects a real worker process death and persists the failed run through terminalization', async () => {
    const logger = mockLogger();
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const events = new InMemoryEventBus();
    const projectId = 'prj_0000000000000001';
    const engine = new WorkflowEngine({ projectId, cache, storage, events, logger, secretProvider: new EnvSecretProvider() });
    const child = fork(fileURLToPath(new URL('../test-fixtures/workflow-worker-death-child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
    });
    children.push(child);
    serveAdapters(child, cache, storage);
    await waitForChildMessage(child, 'ready');
    const workerReady = waitForChildMessage(child, 'worker-ready');
    child.send({ type: 'start' });
    await workerReady;
    const run = await engine.createRun({
      spec: { name: 'worker-dies', version: '1.0.0', on: { manual: true }, jobs: {
        job: { runsOn: 'local', steps: [{ name: 'Hold', uses: 'builtin:shell', with: { run: 'hold' } }] },
      } },
      trigger: { type: 'manual' },
    });
    const startedMessage = waitForChildMessage(child, 'step-started');
    await startedMessage;
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      const restartedLogger = mockLogger();
      const restartedEngine = new WorkflowEngine({ projectId, cache, storage, events, logger: restartedLogger, secretProvider: new EnvSecretProvider() });
      await restartedEngine.cleanupStaleRuns();
      const failed = await restartedEngine.getRun(run.id);
      expect(failed).toMatchObject({
        status: 'failed',
        jobs: [{ status: 'failed', error: { message: 'Daemon restarted — run was abandoned' } }],
        result: { status: 'failed', error: { message: expect.stringContaining('Daemon restarted — run was abandoned') } },
      });
      await expect(restartedEngine.listRuns()).resolves.toEqual([expect.objectContaining({ id: run.id, status: 'failed' })]);
      expect(restartedLogger.messages).toContainEqual(expect.objectContaining({
        msg: 'Workflow run terminal state persisted',
        meta: expect.objectContaining({ runId: run.id, status: 'failed' }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  // case: S-297.1
  it('terminates the surviving shell child and records daemon-restart after the daemon is SIGKILLed', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'workflow-restart-live-child-'));
    roots.push(workspaceRoot);
    const pidFile = join(workspaceRoot, 'child.pid');
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const events = new InMemoryEventBus();
    const projectId = 'prj_0000000000000001';
    const engine = new WorkflowEngine({ projectId, cache, storage, events, logger: mockLogger(), secretProvider: new EnvSecretProvider(), workspaceRoot });
    const daemon = fork(fileURLToPath(new URL('../test-fixtures/workflow-shell-daemon-child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, WORKFLOW_FIXTURE_WORKSPACE: workspaceRoot },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
    });
    children.push(daemon);
    serveAdapters(daemon, cache, storage);
    await waitForChildMessage(daemon, 'ready');
    const workerReady = waitForChildMessage(daemon, 'worker-ready');
    daemon.send({ type: 'start' });
    await workerReady;
    const run = await engine.createRun({
      spec: {
        name: 'restart-live-child', version: '1.0.0', on: { manual: true },
        jobs: { main: { runsOn: 'local', steps: [{
          name: 'Long shell', uses: 'builtin:shell',
          with: { command: `sleep 60 & echo $! > '${pidFile}'; wait`, throwOnError: true },
        }] } },
      },
      trigger: { type: 'manual' }, metadata: { workflowId: 'restart-live-child' },
    });

    let childPid: number | undefined;
    try {
      await vi.waitFor(async () => {
        const contents = await readFile(pidFile, 'utf8').catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return undefined; }
          throw error;
        });
        if (contents === undefined) { throw new Error('waiting for the real shell child to start'); }
        childPid = Number(contents);
        expect(childPid).toBeGreaterThan(1);
      }, { timeout: 8000 });
      await vi.waitFor(async () => {
        const step = (await engine.getRun(run.id))?.jobs[0]?.steps[0];
        expect(step?.processIdentity).toMatchObject({ pid: expect.any(Number), startTime: expect.any(String) });
      }, { timeout: 4000 });

      // The daemon dies without any chance to clean up; its shell child lives in its own process group.
      daemon.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        daemon.once('exit', () => resolve());
      });
      expect(isProcessAlive(childPid!)).toBe(true);
      expect((await engine.getRun(run.id))?.status).toBe('running');

      // The dead daemon's liveness lease lapses (as it does after DAEMON_LEASE_TTL_MS); only Date is faked.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 60_000);
        const restarted = new WorkflowEngine({ projectId, cache, storage, events, logger: mockLogger(), secretProvider: new EnvSecretProvider(), workspaceRoot });
        await restarted.cleanupStaleRuns();
      } finally {
        vi.useRealTimers();
      }

      expect(isProcessAlive(childPid!)).toBe(false);
      const recovered = await engine.getRun(run.id);
      expect(recovered).toMatchObject({
        status: 'failed',
        jobs: [{
          status: 'failed',
          error: { details: { terminationReason: 'daemon-restart' } },
          steps: [{ status: 'failed', error: { details: { terminationReason: 'daemon-restart' } } }],
        }],
      });
    } finally {
      if (childPid !== undefined) {
        try { process.kill(childPid, 'SIGKILL'); }
        catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') { throw error; }
        }
      }
    }
  }, 30000);
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return state.length > 0 && !/^[ZX]/.test(state);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') { return false; }
    if (error instanceof Error && 'status' in error && error.status === 1) { return false; }
    throw error;
  }
}

type AdapterRequest = { type: 'adapter'; id: number; adapter: 'cache' | 'storage'; method: string; args: unknown[] };

async function performCacheOperation(cache: InMemoryCache, request: AdapterRequest): Promise<unknown> {
  const method = cache[request.method as keyof InMemoryCache];
  if (typeof method !== 'function') { throw new Error(`Unsupported cache method ${request.method}`); }
  return Reflect.apply(method, cache, request.args);
}

async function performStorageOperation(storage: InMemoryStorage, request: AdapterRequest): Promise<unknown> {
  const args = [...request.args];
  if (request.method === 'write' && typeof args[1] === 'string') { args[1] = Buffer.from(args[1], 'base64'); }
  if (request.method === 'read') {
    const result = await storage.read(String(args[0]));
    return result?.toString('base64') ?? null;
  }
  const method = storage[request.method as keyof InMemoryStorage];
  if (typeof method !== 'function') { throw new Error(`Unsupported storage method ${request.method}`); }
  return Reflect.apply(method, storage, args);
}

function serveAdapters(child: ChildProcess, cache: InMemoryCache, storage: InMemoryStorage): void {
  child.on('message', async (message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'adapter') { return; }
    const request = message as AdapterRequest;
    try {
      const result = request.adapter === 'cache'
        ? await performCacheOperation(cache, request)
        : await performStorageOperation(storage, request);
      child.send?.({ type: 'adapter-result', id: request.id, result });
    } catch (error) {
      child.send?.({ type: 'adapter-result', id: request.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

function waitForChildMessage(child: ChildProcess, type: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === type) {
        child.off('message', onMessage);
        resolve();
      }
    };
    child.on('message', onMessage);
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`Worker exited before ${type}: ${code ?? signal}`)));
  });
}
