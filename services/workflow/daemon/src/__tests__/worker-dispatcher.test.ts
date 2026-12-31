import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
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
});
