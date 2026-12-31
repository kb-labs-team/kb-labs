import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunManager } from '../../src/rest/run-manager.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { InMemoryEventBus } from '@kb-labs/sdk/testing';
import { resolveLiveSessionRun, sessionScope } from '../../src/rest/session-transport.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import stream from '../../src/ws/session-stream-handler.js';
import stop from '../../src/rest/handlers/stop-handler.js';
import type { PluginContextV3, TypedSender, RestInput } from '@kb-labs/sdk';
import type { ServerMessage, StopRequest } from '../../src/contracts/index.js';
import type { IAgentRunner } from '../../src/sdk/index.js';

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useCache: () => undefined,
  useAnalytics: () => undefined,
  defineWebSocket: (definition: unknown) => definition,
}));

const agent: IAgentRunner = {
  agentId: 'test',
  execute: vi.fn(),
  requestStop: vi.fn(),
  injectUserContext: vi.fn(),
};

afterEach(async () => {
  for (const id of ['recovery-a', 'recovery-b', 'recovery-c']) {
    await RunManager.updateStatus(id, 'completed');
  }
  RunManager.cleanup();
});

describe('run recovery', () => {
  // case: S-365.6
  it('finds only the live run for the same session and project and excludes finished runs', async () => {
    const manager = new SessionManager('/project-a');
    await RunManager.register('recovery-a', 'task', agent, manager, 'session-a', '/project-a');
    await RunManager.register('recovery-b', 'task', agent, manager, 'session-b', '/project-a');
    await RunManager.register('recovery-c', 'task', agent, new SessionManager('/project-b'), 'session-a', '/project-b');
    for (const id of ['recovery-a', 'recovery-b', 'recovery-c']) {
      await RunManager.updateStatus(id, 'running');
    }
    expect(RunManager.getActiveRunId('session-a', '/project-a')).toBe('recovery-a');
    expect(RunManager.getActiveRunId('session-a', '/project-b')).toBe('recovery-c');
    expect(RunManager.getActiveRunId('missing', '/project-a')).toBeUndefined();
    await RunManager.register('recovery-collision', 'task', agent, manager, 'session-a', '/project-a');
    await RunManager.updateStatus('recovery-collision', 'running');
    expect(RunManager.getActiveRunId('session-a', '/project-a')).toBeUndefined();
    await RunManager.updateStatus('recovery-collision', 'completed');
    RunManager.cleanup();
    expect(RunManager.getActiveRunId('session-a', '/project-a')).toBe('recovery-a');
    await RunManager.updateStatus('recovery-a', 'completed');
    expect(RunManager.getActiveRunId('session-a', '/project-a')).toBeUndefined();
  });
});

describe('reconnected session stream', () => {
  // case: S-365.4
  it('delivers only newer buffered deltas after the snapshot and removes the listener on disconnect', async () => {
    let finishProjection!: (projection: { turns: []; seq: number }) => void;
    const projection = vi.spyOn(SessionManager.prototype, 'getProjection').mockReturnValue(
      new Promise((resolve) => { finishProjection = resolve; })
    );
    const ctx = {
      cwd: '/project-a',
      hostContext: { params: { sessionId: 'session-race' } },
      platform: { logger: { info: vi.fn(), error: vi.fn() } },
    } as unknown as PluginContextV3;
    const send = vi.fn(async (_message: ServerMessage) => undefined);
    const sender = { send, close: vi.fn() } as unknown as TypedSender<ServerMessage>;
    const handler = (stream as unknown as {
      handler: {
        onConnect(ctx: PluginContextV3, sender: TypedSender<ServerMessage>): Promise<void>;
        onDisconnect(ctx: PluginContextV3): Promise<void>;
      };
    }).handler;
    const delta = (seq: number) => ({
      kind: 'turn:status' as const, seq, turnId: 'turn-a',
      status: 'completed' as const, completedAt: '2026-12-15T00:00:00Z',
    });
    try {
      const connecting = handler.onConnect(ctx, sender);
      await Promise.resolve();
      RunManager.broadcastSessionDeltas('session-race', [delta(3), delta(5)]);
      finishProjection({ turns: [], seq: 4 });
      await connecting;
      expect(send.mock.calls.map(([message]) => message.type)).toEqual([
        'connection:ready', 'conversation:snapshot', 'turn:delta',
      ]);
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'turn:delta', payload: { sessionId: 'session-race', delta: delta(5) },
      }));
      await handler.onDisconnect(ctx);
      RunManager.broadcastSessionDeltas('session-race', [delta(6)]);
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      await handler.onDisconnect(ctx);
      projection.mockRestore();
    }
  });

  // case: S-488.11
  it('resolves a local owner during a bus timeout only for the matching scope, session and marker', async () => {
    const eventBus = new InMemoryEventBus();
    const ctx = { cwd: '/project-a', tenantId: 'one', platform: { eventBus } } as unknown as PluginContextV3;
    const run = await RunManager.register('recovery-a', 'task', agent, new SessionManager(ctx.cwd), 'session-a', ctx.cwd);
    run.sessionScope = sessionScope(ctx);
    await RunManager.updateStatus(run.runId, 'running');
    expect(await resolveLiveSessionRun(ctx, 'session-a', run.runId)).toEqual({ runId: run.runId, status: 'running' });
    expect(await resolveLiveSessionRun(ctx, 'session-a')).toBeUndefined();
    expect(await resolveLiveSessionRun(ctx, 'session-a', 'other')).toBeUndefined();
    expect(await resolveLiveSessionRun(ctx, 'session-b', run.runId)).toBeUndefined();
    expect(await resolveLiveSessionRun({ ...ctx, tenantId: 'two' }, 'session-a', run.runId)).toBeUndefined();
    await RunManager.updateStatus(run.runId, 'completed');
    expect(await resolveLiveSessionRun(ctx, 'session-a', run.runId)).toBeUndefined();
    expect(eventBus.handlerCount).toBe(0);
  });

  // case: S-488.11
  it('identifies an unconfirmed run without making it stoppable', async () => {
    const controls = vi.spyOn(SessionControls, 'read').mockResolvedValue({
      pendingMessages: [], queueRevision: 0, activeRunId: 'missing-run',
    });
    const projection = vi.spyOn(SessionManager.prototype, 'getProjection').mockResolvedValue({ turns: [], seq: 4 });
    const ctx = {
      cwd: '/project-a', hostContext: { params: { sessionId: 'session-a' } },
      platform: { logger: { info: vi.fn(), error: vi.fn() } },
    } as unknown as PluginContextV3;
    const send = vi.fn().mockResolvedValue(undefined);
    const sender = { send, close: vi.fn() } as unknown as TypedSender<ServerMessage>;
    const handler = (stream as unknown as {
      handler: {
        onConnect(ctx: PluginContextV3, sender: TypedSender<ServerMessage>): Promise<void>;
        onDisconnect(ctx: PluginContextV3): Promise<void>;
      };
    }).handler;
    try {
      await handler.onConnect(ctx, sender);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'conversation:snapshot',
        payload: expect.objectContaining({
          sessionId: 'session-a', recoveryStatus: 'interrupted', interruptedRunId: 'missing-run', activeRunId: undefined,
        }),
      }));
    } finally {
      await handler.onDisconnect(ctx);
      controls.mockRestore();
      projection.mockRestore();
    }
  });

  // case: S-365.6
  it('sends the live run in the snapshot and stops that runner', async () => {
    const manager = new SessionManager('/project-a');
    await RunManager.register('recovery-a', 'task', agent, manager, 'session-a', '/project-a');
    await RunManager.updateStatus('recovery-a', 'running');
    const projection = vi.spyOn(SessionManager.prototype, 'getProjection').mockResolvedValue({ turns: [], seq: 4 });
    const ctx = {
      cwd: '/project-a',
      hostContext: { params: { sessionId: 'session-a' } },
      platform: { logger: { info: vi.fn(), error: vi.fn() } },
    } as unknown as PluginContextV3;
    const send = vi.fn().mockResolvedValue(undefined);
    const sender = { send, close: vi.fn() } as unknown as TypedSender<ServerMessage>;
    const handler = (stream as unknown as {
      handler: {
        onConnect(ctx: PluginContextV3, sender: TypedSender<ServerMessage>): Promise<void>;
        onDisconnect(ctx: PluginContextV3): Promise<void>;
      };
    }).handler;
    try {
      await handler.onConnect(ctx, sender);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'conversation:snapshot',
        payload: expect.objectContaining({ sessionId: 'session-a', activeRunId: 'recovery-a', seq: 4 }),
      }));
      const input = { params: { runId: 'recovery-a' }, body: {} } as unknown as RestInput<StopRequest>;
      const otherProject = { ...ctx, cwd: '/project-b' };
      expect(await stop.execute(otherProject, input)).toMatchObject({ stopped: false, finalStatus: 'not_found' });
      expect(agent.requestStop).not.toHaveBeenCalled();
      expect(await stop.execute(ctx, input)).toMatchObject({ stopped: true, runId: 'recovery-a' });
      expect(agent.requestStop).toHaveBeenCalled();
      expect(await stop.execute(ctx, input)).toMatchObject({ stopped: true, finalStatus: 'stopping' });
      expect(agent.requestStop).toHaveBeenCalledTimes(1);
      await RunManager.updateStatus('recovery-a', 'stopped');
      expect(await stop.execute(ctx, input)).toMatchObject({ stopped: false, finalStatus: 'already_completed' });
    } finally {
      await handler.onDisconnect(ctx);
      projection.mockRestore();
    }
  });
});
