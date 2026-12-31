import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { InMemoryCache, InMemoryDocumentDatabase, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { mockLogger } from '@kb-labs/shared-testing';
import { EnvSecretProvider, WorkflowEngine } from '@kb-labs/workflow-engine';
import { createWorkflowExecutionBackendFixture } from '../../test-fixtures/execution-backend-fixture.js';
import { createWorkflowWorker } from '../worker.js';

const SHELL_SPEC = {
  name: 'dispatcher-fixture',
  version: '1.0.0',
  on: { manual: true as const },
  jobs: {
    main: {
      runsOn: 'local' as const,
      steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo ok' } }],
    },
  },
};

function makeEngine(root: string, projectId: string) {
  const logger = mockLogger();
  const secretProvider = new EnvSecretProvider();
  const engine = new WorkflowEngine({
    projectId,
    workspaceRoot: root,
    cache: new InMemoryCache(),
    storage: new InMemoryStorage(),
    events: new InMemoryEventBus(),
    logger,
    secretProvider,
  });
  return { engine, logger, secretProvider };
}

describe('WorkflowWorker single dispatcher with wake-up and backoff (S-480.2)', () => {
  // case: S-480.2
  it('backs off from a single dispatcher loop when idle instead of concurrency independent loops', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-idle-'));
    try {
      const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_idle');
      const nextJobSpy = vi.spyOn(engine, 'nextJob');
      const fixture = createWorkflowExecutionBackendFixture();
      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_idle',
        concurrency: 5,
        idlePollMinMs: 25,
        idlePollMaxMs: 100,
      });

      const running = worker.start();
      await new Promise((resolve) => setTimeout(resolve, 260));
      await worker.stop();
      await running;

      // Single backing-off dispatcher: ~0, 25, 75, 175 -> 4-5 calls (not 5 * 10 = 50).
      expect(nextJobSpy.mock.calls.length).toBeLessThanOrEqual(7);
      nextJobSpy.mockRestore();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('wakes immediately when work is enqueued during idle backoff', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-wake-'));
    try {
      const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_wake');
      const fixture = createWorkflowExecutionBackendFixture();
      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_wake',
        concurrency: 3,
        idlePollMinMs: 1000,
        idlePollMaxMs: 4000,
      });

      const running = worker.start();
      await new Promise((resolve) => setTimeout(resolve, 40));

      const t0 = Date.now();
      const run = await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      while (Date.now() - t0 < 500) {
        const current = await engine.getRun(run.id);
        if (current?.status === 'success') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const elapsedMs = Date.now() - t0;

      await worker.stop();
      await running;

      expect((await engine.getRun(run.id))?.status).toBe('success');
      expect(fixture.execute).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBeLessThan(350);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('bounds concurrent execution to concurrency when more ready jobs are queued', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-par-'));
    try {
      const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_parallel');
      let inFlight = 0;
      let maxInFlight = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });

      const fixture = createWorkflowExecutionBackendFixture();
      fixture.execute.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (maxInFlight >= 2) {
          release();
        }
        await gate;
        inFlight -= 1;
        return { ok: true as const, data: { status: 'success', outputs: {} }, executionTimeMs: 1 };
      });

      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_parallel',
        concurrency: 2,
        idlePollMinMs: 100,
        idlePollMaxMs: 500,
      });

      const runs = await Promise.all([
        engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } }),
        engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } }),
        engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } }),
        engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } }),
      ]);

      const running = worker.start();
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const statuses = await Promise.all(runs.map((r) => engine.getRun(r.id).then((x) => x?.status)));
        if (statuses.every((s) => s === 'success')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      release();
      await worker.stop();
      await running;

      expect(maxInFlight).toBe(2);
      expect(fixture.execute).toHaveBeenCalledTimes(4);
      for (const r of runs) {
        expect((await engine.getRun(r.id))?.status).toBe('success');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('propagates execution rejections during shutdown drain instead of swallowing them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-drain-err-'));
    try {
      const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_drain_err');
      const run = await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      let entered!: () => void;
      let release!: () => void;
      const inGetRun = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(engine, 'getRun').mockImplementationOnce(async () => {
        entered();
        await gate;
        throw new Error('prep failed during shutdown');
      });

      const fixture = createWorkflowExecutionBackendFixture();
      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_drain_err',
        concurrency: 1,
        idlePollMinMs: 100,
        idlePollMaxMs: 500,
      });

      const running = worker.start();
      await inGetRun;
      const stopPromise = worker.stop();
      release();
      await expect(stopPromise).rejects.toThrow('prep failed during shutdown');
      await running;
      expect(run.id).toBeTruthy();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('does not storm polls when an overdue durable retry is deferred in memory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-defer-'));
    const logger = mockLogger();
    const secretProvider = new EnvSecretProvider();
    const engine = new WorkflowEngine({
      projectId: 'prj_dispatcher_defer',
      workspaceRoot: root,
      cache: new InMemoryCache(),
      storage: new InMemoryStorage(),
      documentDatabase: new InMemoryDocumentDatabase(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider,
    });
    try {
      const run = await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      // Drain the initial queued entry so only the durable retry remains.
      await engine.nextJob();
      const job = run.jobs[0]!;
      const overdueAt = Date.now() - 100;
      await engine.getStateStore().updateRun(run.id, (draft) => {
        draft.status = 'running';
        const target = draft.jobs[0]!;
        target.status = 'failed';
        target.blocked = false;
        target.attempt = 1;
        target.retryIntent = {
          attempt: 1,
          dueAt: overdueAt,
          state: 'pending',
        };
      });

      await engine.rescheduleJob(
        {
          id: `${job.id}:retry:1`,
          runId: run.id,
          jobId: job.id,
          jobName: job.jobName,
          priority: 'normal',
          enqueuedAt: new Date().toISOString(),
          availableAt: overdueAt,
          retryAttempt: 1,
        },
        5000,
      );

      const delay = await engine.getNextRetryDelayMs();
      expect(delay).not.toBeNull();
      expect(delay!).toBeGreaterThan(1000);

      const nextJobSpy = vi.spyOn(engine, 'nextJob');
      const fixture = createWorkflowExecutionBackendFixture();
      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_defer',
        concurrency: 1,
        idlePollMinMs: 60,
        idlePollMaxMs: 500,
      });

      const running = worker.start();
      await new Promise((resolve) => setTimeout(resolve, 220));
      await worker.stop();
      await running;

      // Without deferral awareness this spun ~200+ polls in 250ms.
      expect(nextJobSpy.mock.calls.length).toBeLessThanOrEqual(6);
      nextJobSpy.mockRestore();
    } finally {
      await engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('preserves a delayed wakeup arriving while a shorter idle wait is active', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-delayed-wake-'));
    const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_delayed_wake');
    try {
      await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      const entry = await engine.nextJob();
      expect(entry).not.toBeNull();

      const t0 = Date.now();
      let admittedAt: number | undefined;
      let markAdmitted!: () => void;
      const admitted = new Promise<void>((resolve) => { markAdmitted = resolve; });

      const fixture = createWorkflowExecutionBackendFixture();
      fixture.execute.mockImplementation(async () => {
        admittedAt = Date.now() - t0;
        markAdmitted();
        return { ok: true as const, data: { status: 'success', outputs: {} }, executionTimeMs: 1 };
      });

      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_delayed_wake',
        concurrency: 1,
        idlePollMinMs: 100,
        idlePollMaxMs: 1000,
      });

      const running = worker.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Due around t=140ms — later than the active ~100ms waiter, but well
      // before the subsequent ~300ms exponential backoff wakeup.
      await engine.rescheduleJob(entry!, 120);

      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        admitted,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out waiting for delayed job')), 1000);
        }),
      ]);
      if (timer) { clearTimeout(timer); }

      await worker.stop();
      await running;

      expect(admittedAt).toBeDefined();
      expect(admittedAt!).toBeGreaterThanOrEqual(110);
      expect(admittedAt!).toBeLessThan(230);
    } finally {
      await engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('ignores non-retrying runs with null nextRetryAt when finding earliest durable retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-null-retry-'));
    const logger = mockLogger();
    const secretProvider = new EnvSecretProvider();
    const engine = new WorkflowEngine({
      projectId: 'prj_dispatcher_null_retry',
      workspaceRoot: root,
      cache: new InMemoryCache(),
      storage: new InMemoryStorage(),
      documentDatabase: new InMemoryDocumentDatabase(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider,
    });
    try {
      const runWithRetry = await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      await engine.getStateStore().updateRun(runWithRetry.id, (draft) => {
        draft.status = 'running';
        const target = draft.jobs[0]!;
        target.status = 'failed';
        target.blocked = false;
        target.attempt = 1;
        target.retryIntent = {
          attempt: 1,
          dueAt: Date.now() + 2000,
          state: 'pending',
        };
      });

      // Normal non-retrying run persists nextRetryAt: null.
      await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });

      const delay = await engine.getNextRetryDelayMs();
      expect(delay).not.toBeNull();
      expect(delay!).toBeGreaterThan(0);
      expect(delay!).toBeLessThanOrEqual(2500);
    } finally {
      await engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('bounds getNextRetryDelayMs to admission backoff expiry for overdue durable retries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-adm-backoff-'));
    const logger = mockLogger();
    const secretProvider = new EnvSecretProvider();
    let blockAdmission = false;
    const engine = new WorkflowEngine({
      projectId: 'prj_dispatcher_adm_backoff',
      workspaceRoot: root,
      cache: new InMemoryCache(),
      storage: new InMemoryStorage(),
      documentDatabase: new InMemoryDocumentDatabase(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider,
      projectAdmission: {
        registrationId: 'reg_backoff',
        admit: async <T>(fn: () => Promise<T> | T): Promise<T> => {
          if (blockAdmission) {
            throw Object.assign(new Error('transient'), { transient: true });
          }
          return fn();
        },
        isUnavailable: () => false,
        isTransientlyUnavailable: (err: unknown) => Boolean((err as { transient?: boolean })?.transient),
      },
    });
    try {
      const run = await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      await engine.nextJob();
      await engine.getStateStore().updateRun(run.id, (draft) => {
        draft.status = 'running';
        const target = draft.jobs[0]!;
        target.status = 'failed';
        target.blocked = false;
        target.attempt = 1;
        target.retryIntent = {
          attempt: 1,
          dueAt: Date.now() - 100,
          state: 'pending',
        };
      });

      blockAdmission = true;
      expect(await engine.nextJob()).toBeNull();

      const delay = await engine.getNextRetryDelayMs();
      expect(delay).not.toBeNull();
      expect(delay!).toBeGreaterThan(0);
      expect(delay!).toBeLessThanOrEqual(1100);
    } finally {
      await engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-480.2
  it('does not drop the 65th distinct pending future wakeup deadline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-wf-disp-65-deadlines-'));
    const { engine, logger, secretProvider } = makeEngine(root, 'prj_dispatcher_65_deadlines');
    try {
      await engine.createRun({ spec: SHELL_SPEC, trigger: { type: 'manual' } });
      const entry = await engine.nextJob();
      expect(entry).not.toBeNull();

      const t0 = Date.now();
      let admittedAt: number | undefined;
      let markAdmitted!: () => void;
      const admitted = new Promise<void>((resolve) => { markAdmitted = resolve; });

      const fixture = createWorkflowExecutionBackendFixture();
      fixture.execute.mockImplementation(async () => {
        admittedAt = Date.now() - t0;
        markAdmitted();
        return { ok: true as const, data: { status: 'success', outputs: {} }, executionTimeMs: 1 };
      });

      const worker = await createWorkflowWorker({
        engine,
        secretProvider,
        cliApi: {} as IEntityRegistry,
        logger,
        platform: {
          executionBackend: fixture.backend,
          hasExecutionBackend: true,
          getAdapter: () => undefined,
        },
        workspaceRoot: root,
        projectRoot: root,
        projectId: 'prj_dispatcher_65_deadlines',
        concurrency: 1,
        idlePollMinMs: 2000,
        idlePollMaxMs: 5000,
      });

      const running = worker.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      for (let i = 0; i < 64; i++) {
        engine.getScheduler().notifyEnqueued(40 + i);
      }
      await engine.rescheduleJob(entry!, 180);

      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        admitted,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out waiting for 65th deadline job')), 1200);
        }),
      ]);
      if (timer) { clearTimeout(timer); }

      await worker.stop();
      await running;

      expect(admittedAt).toBeDefined();
      expect(admittedAt!).toBeLessThan(600);
    } finally {
      await engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
