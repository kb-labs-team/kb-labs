import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { createContextLogger } from '@kb-labs/core-platform';
import { deriveProjectId } from '@kb-labs/core-project-registry';
import { ProjectRuntimeManager, type RuntimeLauncher, type RuntimeProcess } from '../project-runtime/manager.js';
import { createProjectRouting } from '../project-runtime/routing.js';

function makeFakeProcess(port: number): RuntimeProcess {
  let stopResolve: (() => void) | undefined;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    stopResolve = () => resolve({ code: 0, signal: null });
  });
  return {
    pid: 12345,
    address: { host: '127.0.0.1', port },
    token: 'tok-reg-1',
    exited,
    stop: async () => { stopResolve?.(); },
    outputTail: () => '',
  };
}

describe('ProjectRuntimeManager.acquireIfReady registration guard (S-476.1)', () => {
  // case: S-476.1
  it('treats a live runtime from a previous registrationId as inactive without spawning', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'kb-passive-reg-'));
    const projectId = deriveProjectId(projectRoot);
    const logger = createContextLogger(new NoOpLogger(), {
      applicationId: 'kb',
      serviceId: 'host',
      instanceId: 'test',
      layer: 'host',
    });
    const launch = vi.fn(async () => makeFakeProcess(41234));
    const launcher: RuntimeLauncher = {
      launch,
      probe: async () => true,
    };
    const withActiveRegistration = vi.fn(async (_ctx, op) => op());
    const manager = new ProjectRuntimeManager({
      launcher,
      logger,
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 2_000,
      startPollMs: 10,
      healthIntervalMs: 60_000,
      withActiveRegistration,
    });

    try {
      const lease = await manager.acquire({
        id: projectId,
        root: projectRoot,
        registrationId: 'reg-old',
      });
      lease.release();
      expect(launch).toHaveBeenCalledTimes(1);

      const routing = createProjectRouting({
        registry: {
          getById: async () => ({
            project: {
              id: projectId,
              path: projectRoot,
              name: 'Demo',
              status: 'active',
              registrationId: 'reg-new',
            },
            pathExists: true,
          }),
        } as unknown as Parameters<typeof createProjectRouting>[0]['registry'],
        manager,
        logger,
      });

      const passive = await routing.acquireIfReady!(projectId);
      expect(passive).toEqual({ status: 'inactive', runtimeState: 'stopped' });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(withActiveRegistration).toHaveBeenCalledWith(
        { projectId, projectRoot, registrationId: 'reg-new' },
        expect.any(Function),
      );
    } finally {
      await manager.stopAll();
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
