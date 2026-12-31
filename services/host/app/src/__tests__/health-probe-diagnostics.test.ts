import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContextLogger, type IContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { probeRuntime, probeRuntimeDetailed } from '../project-runtime/launcher.js';
import {
  ProjectRuntimeManager,
  type RuntimeLauncher,
  type RuntimeProcess,
  type RuntimeProject,
} from '../project-runtime/manager.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not determine free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function captureContextLogger() {
  const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const base = new NoOpLogger();
  base.warn = (message: string, meta?: Record<string, unknown>) => { warns.push({ message, meta }); };
  const logger: IContextLogger = createContextLogger(base, {
    applicationId: 'host-test',
    serviceId: 'host-test',
    instanceId: 'test',
    layer: 'service',
  });
  return { logger, warns };
}

describe('project-runtime health probe diagnostics', () => {
  // case: S-242.5
  it('records timeout latency JSON via recordHealthStatus when /__runtime/health hangs', async () => {
    const server = createServer((_req, _res) => {
      // Intentionally hang past probe timeout.
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }

    let recordedStatus: { code: number; body: string } | undefined;
    const runtime: RuntimeProcess = {
      pid: undefined,
      address: { host: '127.0.0.1', port: addr.port },
      token: 'secret-token',
      exited: new Promise(() => {}),
      stop: async () => {},
      outputTail: () => '',
      recordHealthStatus(code, body) {
        recordedStatus = { code, body };
      },
      lastHealthStatus() {
        return recordedStatus ? `HTTP ${recordedStatus.code}: ${recordedStatus.body}` : '';
      },
    };

    const ok = await probeRuntime(runtime);
    expect(ok).toBe(false);
    expect(recordedStatus?.code).toBe(0);
    const parsed = JSON.parse(recordedStatus?.body ?? '{}') as Record<string, unknown>;
    expect(parsed.reason).toBe('timeout');
    expect(parsed.timeoutMs).toBe(2000);
    expect(typeof parsed.durationMs).toBe('number');
    expect((parsed.durationMs as number) >= 1800).toBe(true);
  });

  // case: S-242.5
  it('records connection error code and latency when /__runtime/health refuses connection', async () => {
    const port = await getFreePort();
    let recordedStatus: { code: number; body: string } | undefined;
    const runtime: RuntimeProcess = {
      pid: undefined,
      address: { host: '127.0.0.1', port },
      token: 'secret-token',
      exited: new Promise(() => {}),
      stop: async () => {},
      outputTail: () => '',
      recordHealthStatus(code, body) {
        recordedStatus = { code, body };
      },
      lastHealthStatus() {
        return recordedStatus ? `HTTP ${recordedStatus.code}: ${recordedStatus.body}` : '';
      },
    };

    const ok = await probeRuntime(runtime);
    expect(ok).toBe(false);
    expect(recordedStatus?.code).toBe(0);
    const parsed = JSON.parse(recordedStatus?.body ?? '{}') as Record<string, unknown>;
    expect(parsed.reason).toBe('error');
    expect(parsed.code).toBe('ECONNREFUSED');
    expect(typeof parsed.durationMs).toBe('number');
  });

  // case: S-242.5
  it('settles false promptly when runtime disconnects mid-response after headers so health monitoring never stalls', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': '128',
      });
      res.write('{"status":"o');
      setTimeout(() => {
        res.socket?.destroy();
      }, 20);
    });
    servers.push(server);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') { throw new Error('Expected TCP address'); }

    let recordedStatus: { code: number; body: string } | undefined;
    const runtime: RuntimeProcess = {
      pid: undefined,
      address: { host: '127.0.0.1', port: addr.port },
      token: 'secret-token',
      exited: new Promise(() => {}),
      stop: async () => {},
      outputTail: () => '',
      recordHealthStatus(code, body) {
        recordedStatus = { code, body };
      },
      lastHealthStatus() {
        return recordedStatus ? `HTTP ${recordedStatus.code}: ${recordedStatus.body}` : '';
      },
    };

    const startedAt = Date.now();
    const ok = await probeRuntime(runtime);
    const elapsedMs = Date.now() - startedAt;
    expect(ok).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(recordedStatus?.code).toBe(0);
    const parsed = JSON.parse(recordedStatus?.body ?? '{}') as Record<string, unknown>;
    expect(['error', 'interrupted']).toContain(parsed.reason);
  });

  // case: S-242.5
  it('prevents overlapping health probes and logs diagnostic context on first failure and kill', async () => {
    vi.useFakeTimers();
    try {
      const { logger, warns } = captureContextLogger();
      let activeProbes = 0;
      let maxActiveProbes = 0;
      let probeCalls = 0;
      let stopCalls = 0;
      let resolveFirstProbe: ((healthy: boolean) => void) | undefined;
      let lastStatus = 'HTTP 0: {"reason":"timeout","durationMs":2001,"timeoutMs":2000}';
      let resolveExit!: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void;

      const runtime: RuntimeProcess = {
        pid: undefined,
        address: { host: '127.0.0.1', port: 43210 },
        token: 'tok',
        exited: new Promise((resolve) => { resolveExit = resolve; }),
        stop: async () => {
          stopCalls += 1;
          resolveExit({ code: 0, signal: null });
        },
        outputTail: () => '',
        lastHealthStatus: () => lastStatus,
      };

      const launcher: RuntimeLauncher = {
        launch: async () => runtime,
        probe: async () => {
          probeCalls += 1;
          activeProbes += 1;
          maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
          try {
            if (probeCalls === 1) {
              // Startup readiness probe succeeds immediately.
              return true;
            }
            if (probeCalls === 2) {
              return await new Promise<boolean>((resolve) => {
                resolveFirstProbe = resolve;
              });
            }
            lastStatus = 'HTTP 503: {"status":"degraded"}';
            return false;
          } finally {
            activeProbes -= 1;
          }
        },
      };

      const manager = new ProjectRuntimeManager({
        launcher,
        logger,
        maxActiveProjects: 2,
        idleTimeoutMs: 0,
        startTimeoutMs: 5_000,
        startPollMs: 10,
        healthIntervalMs: 100,
        healthFailureThreshold: 2,
      });

      const project: RuntimeProject = { id: 'prj_health_diag', root: '/tmp/prj_health_diag' };
      const lease = await manager.acquire(project);
      lease.release();

      // Trigger first health monitor probe and keep it hanging across 3 more intervals.
      await vi.advanceTimersByTimeAsync(350);
      expect(probeCalls).toBe(2);
      expect(maxActiveProbes).toBe(1);

      // Fail first monitor probe -> logs diagnostic warning on failure #1.
      resolveFirstProbe?.(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(warns.some((w) => w.meta?.failures === 1 && w.meta?.threshold === 2 && String(w.meta?.lastHealthStatus).includes('timeout'))).toBe(true);

      // Next probe fails -> reaches threshold=2 -> logs diagnostic warning and kills runtime.
      await vi.advanceTimersByTimeAsync(120);
      expect(stopCalls).toBe(1);
      expect(warns.some((w) => w.meta?.failures === 2 && w.meta?.threshold === 2 && String(w.meta?.lastHealthStatus).includes('503'))).toBe(true);

      await manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  // case: S-480.4
  // case: S-480.5
  it('defers health failure counting during observer_stalled probes up to the grace cap, then recovers', async () => {
    vi.useFakeTimers();
    try {
      const { logger, warns } = captureContextLogger();
      let probeCalls = 0;
      let stopCalls = 0;
      let resolveExit!: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void;

      const runtime: RuntimeProcess = {
        pid: undefined,
        address: { host: '127.0.0.1', port: 43211 },
        token: 'tok',
        exited: new Promise((resolve) => { resolveExit = resolve; }),
        stop: async () => {
          stopCalls += 1;
          resolveExit({ code: 0, signal: null });
        },
        outputTail: () => '',
      };

      const launcher = {
        launch: async () => runtime,
        probe: async () => true,
        probeDetailed: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            return { status: 'healthy' as const, statusCode: 200, durationMs: 5, observerLagMs: 1 };
          }
          return { status: 'observer_stalled' as const, durationMs: 2005, observerLagMs: 1500, detail: 'host stalled' };
        },
      } as RuntimeLauncher;

      const manager = new ProjectRuntimeManager({
        launcher,
        logger,
        maxActiveProjects: 2,
        idleTimeoutMs: 0,
        startTimeoutMs: 5_000,
        startPollMs: 10,
        healthIntervalMs: 100,
        healthFailureThreshold: 2,
        maxConsecutiveStalledProbes: 3,
      } as ConstructorParameters<typeof ProjectRuntimeManager>[0]);

      const lease = await manager.acquire({ id: 'prj_stall', root: '/tmp/prj_stall' });
      lease.release();

      // Startup uses boolean probe(); monitor tick 1 (100ms) is healthy,
      // ticks 2-4 (200-400ms) are observer_stalled -> deferred (cap=3), runtime NOT stopped.
      await vi.advanceTimersByTimeAsync(450);
      expect(stopCalls).toBe(0);
      expect(warns.some((w) => w.message.includes('deferred'))).toBe(true);
      expect(manager.status().observerStallDeferrals).toBe(3);

      // Ticks 5 & 6 (500-600ms) exceed grace cap=3 and reach healthFailureThreshold=2 -> stopped.
      await vi.advanceTimersByTimeAsync(250);
      expect(stopCalls).toBe(1);
      // Deferrals counter counts ONLY probes actually deferred inside the grace cap.
      expect(manager.status().observerStallDeferrals).toBe(3);

      await manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  // case: S-480.4
  it('returns runtime_unresponsive cleanly without throwing or leaking timers on invalid timeout', async () => {
    const runtime: RuntimeProcess = {
      pid: undefined,
      address: { host: '127.0.0.1', port: 43213 },
      token: 'tok',
      exited: new Promise(() => {}),
      stop: async () => {},
      outputTail: () => '',
    };
    const outcome = await probeRuntimeDetailed(runtime, { timeoutMs: -1 });
    expect(outcome.status).toBe('runtime_unresponsive');
    expect(outcome.detail).toBe('invalid_timeout');
  });

  // case: S-480.4
  it('still stops and restarts a runtime on runtime_unresponsive probes', async () => {
    vi.useFakeTimers();
    try {
      const { logger } = captureContextLogger();
      let probeCalls = 0;
      let stopCalls = 0;
      let resolveExit!: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void;

      const runtime: RuntimeProcess = {
        pid: undefined,
        address: { host: '127.0.0.1', port: 43212 },
        token: 'tok',
        exited: new Promise((resolve) => { resolveExit = resolve; }),
        stop: async () => {
          stopCalls += 1;
          resolveExit({ code: 0, signal: null });
        },
        outputTail: () => '',
      };

      const launcher = {
        launch: async () => runtime,
        probe: async () => true,
        probeDetailed: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            return { status: 'healthy' as const, statusCode: 200, durationMs: 2, observerLagMs: 1 };
          }
          return { status: 'runtime_unresponsive' as const, durationMs: 2001, observerLagMs: 5, detail: 'timeout' };
        },
      } as RuntimeLauncher;

      const manager = new ProjectRuntimeManager({
        launcher,
        logger,
        maxActiveProjects: 2,
        idleTimeoutMs: 0,
        startTimeoutMs: 5_000,
        startPollMs: 10,
        healthIntervalMs: 100,
        healthFailureThreshold: 2,
      });

      const lease = await manager.acquire({ id: 'prj_hang', root: '/tmp/prj_hang' });
      lease.release();

      // Startup uses boolean probe(); first monitor tick (100ms) sees healthy,
      // ticks at 200ms and 300ms return runtime_unresponsive -> threshold=2 -> stop.
      await vi.advanceTimersByTimeAsync(350);
      expect(stopCalls).toBe(1);

      await manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });
});
