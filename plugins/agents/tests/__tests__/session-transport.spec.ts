import { describe, expect, it, vi } from 'vitest';
vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  defineWebSocket: (definition: unknown) => definition,
}));
import { SessionTransport } from '../../src/rest/session-transport.js';
import { InMemoryEventBus } from '@kb-labs/sdk/testing';

describe('session transport across isolated workers', () => {
  // case: S-364.25
  it('orders scoped messages and releases a subscription from another worker', async () => {
    const bus = new InMemoryEventBus();
    const writer = new SessionTransport(bus);
    const reader = new SessionTransport(bus);
    const received = vi.fn();
    const other = vi.fn();
    reader.subscribe('/project-a', 'chat', 'connection-a', received);
    reader.subscribe('/project-b', 'chat', 'connection-b', other);
    await writer.publish('/project-a', 'chat', { kind: 'deltas', deltas: [] });
    await writer.publish('/project-a', 'chat', { kind: 'run:completed', runId: 'r', success: true, summary: '', durationMs: 1, seq: 2 });
    expect(received.mock.calls.map(([p]) => p.kind)).toEqual(['deltas', 'run:completed']);
    expect(other).not.toHaveBeenCalled();
    await writer.disconnect('/project-a', 'chat', 'connection-a');
    await writer.publish('/project-a', 'chat', { kind: 'deltas', deltas: [] });
    expect(received).toHaveBeenCalledTimes(2);
    expect(bus.handlerCount).toBe(2);
    reader.close();
    writer.close();
    expect(bus.handlerCount).toBe(0);
  });

  // case: S-364.25
  it('finds only a live run in the same project and session', async () => {
    const bus = new InMemoryEventBus();
    const writer = new SessionTransport(bus);
    const reader = new SessionTransport(bus);
    const release = writer.track('/project-a', 'chat', { runId: 'r', status: 'running' });
    expect(await reader.active('/project-a', 'chat')).toEqual({ runId: 'r', status: 'running' });
    expect(await reader.active('/project-b', 'chat')).toBeUndefined();
    release();
    expect(await reader.active('/project-a', 'chat')).toBeUndefined();
    writer.close();
    reader.close();
    expect(bus.handlerCount).toBe(0);
  });
});

import stream from '../../src/ws/session-stream-handler.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import { sessionScope } from '../../src/rest/session-transport.js';
import type { PluginContextV3, TypedSender } from '@kb-labs/sdk';
import type { ServerMessage } from '../../src/contracts/index.js';

// case: S-364.25
it('restores a remote live snapshot and disconnects on a different worker', async () => {
  const bus = new InMemoryEventBus();
  const writer = new SessionTransport(bus);
  const ctx = {
    cwd: '/project-a', tenantId: 'tenant-a',
    hostContext: { params: { sessionId: 'chat' }, connectionId: 'connection-a' },
    platform: { eventBus: bus, logger: { info: vi.fn(), error: vi.fn() } },
  } as unknown as PluginContextV3;
  const release = writer.track(sessionScope(ctx), 'chat', { runId: 'remote', status: 'running' });
  const projection = vi.spyOn(SessionManager.prototype, 'getProjection').mockResolvedValue({ turns: [], seq: 4 });
  const controls = vi.spyOn(SessionControls, 'read').mockResolvedValue({ activeRunId: 'remote', pendingMessages: [], queueRevision: 0 });
  const send = vi.fn(async (_message: ServerMessage) => undefined);
  const sender = { send, close: vi.fn() } as unknown as TypedSender<ServerMessage>;
  const handler = (stream as unknown as { handler: {
    onConnect(ctx: PluginContextV3, sender: TypedSender<ServerMessage>): Promise<void>;
    onDisconnect(ctx: PluginContextV3): Promise<void>;
  } }).handler;
  try {
    await handler.onConnect(ctx, sender);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'conversation:snapshot', payload: expect.objectContaining({ activeRunId: 'remote', runStatus: 'running' }),
    }));
    await writer.publish(sessionScope(ctx), 'chat', { kind: 'deltas', deltas: [
      { kind: 'turn:status', seq: 5, turnId: 'a', status: 'completed', completedAt: '2026-12-15T00:00:00Z' },
    ] });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn:delta' }));
    await handler.onDisconnect({ ...ctx } as PluginContextV3);
    const count = send.mock.calls.length;
    await writer.publish(sessionScope(ctx), 'chat', { kind: 'deltas', deltas: [] });
    expect(send).toHaveBeenCalledTimes(count);
    expect(sessionScope({ ...ctx, tenantId: 'tenant-b' })).not.toBe(sessionScope(ctx));
  } finally { release(); projection.mockRestore(); controls.mockRestore(); }
});

describe('remote project-isolated sessionScope', () => {
  // case: S-420.3
  it('isolates distinct projectIds sharing /workspace and aligns the same projectId across cwds', async () => {
    const bus = new InMemoryEventBus();
    const transport = new SessionTransport(bus);
    const makeCtx = (overrides: Partial<PluginContextV3>): PluginContextV3 => ({
      cwd: '/workspace',
      tenantId: 'tenant-a',
      hostContext: { tenantId: 'tenant-a' },
      platform: { eventBus: bus, logger: { info: vi.fn(), error: vi.fn() } },
      ...overrides,
    } as unknown as PluginContextV3);

    const alphaNode = makeCtx({ projectId: 'prj_alpha', cwd: '/workspace' });
    const betaNode = makeCtx({ projectId: 'prj_beta', cwd: '/workspace' });
    const alphaControlPlane = makeCtx({ projectId: 'prj_alpha', cwd: '/srv/control-plane' });
    const legacyA = makeCtx({ projectId: undefined, cwd: '/local/a' });
    const legacyB = makeCtx({ projectId: '_platform', cwd: '/local/b' });

    expect(sessionScope(alphaNode)).not.toBe(sessionScope(betaNode));
    expect(sessionScope(alphaNode)).toBe(sessionScope(alphaControlPlane));
    expect(sessionScope(legacyA)).not.toBe(sessionScope(legacyB));
    expect(sessionScope(makeCtx({ projectId: '_platform', cwd: '/local/a' }))).toBe(sessionScope(legacyA));

    const alphaEvents: string[] = [];
    const betaEvents: string[] = [];
    const unsubAlpha = transport.subscribe(sessionScope(alphaControlPlane), 's-1', 'c-alpha', payload => {
      alphaEvents.push(payload.kind);
    });
    const unsubBeta = transport.subscribe(sessionScope(betaNode), 's-1', 'c-beta', payload => {
      betaEvents.push(payload.kind);
    });
    try {
      await transport.publish(sessionScope(alphaNode), 's-1', {
        kind: 'run:completed', runId: 'r-1', success: true, summary: '', durationMs: 1, seq: 1,
      });
      expect(alphaEvents).toEqual(['run:completed']);
      expect(betaEvents).toEqual([]);
    } finally {
      unsubAlpha();
      unsubBeta();
      transport.close();
    }
  });
});

// case: S-364.25
it('publishes ordered session frames without leaving a websocket callback in the worker', async () => {
  const { publishSession } = await import('../../src/rest/session-transport.js');
  const publishWebSocketFrames = vi.fn(async () => {});
  const bus = new InMemoryEventBus();
  const ctx = {
    cwd: '/project-a', tenantId: 'tenant-a', projectId: 'project-a', publishWebSocketFrames,
    platform: { eventBus: bus, logger: { error: vi.fn() } },
  } as unknown as PluginContextV3;
  await publishSession(ctx, 'chat', { kind: 'deltas', deltas: [
    { kind: 'turn:status', seq: 5, turnId: 'a', status: 'completed', completedAt: '2026-12-15T00:00:00Z' },
  ] });
  expect(publishWebSocketFrames).toHaveBeenCalledWith('/session/:sessionId', 'chat', [
    expect.objectContaining({ type: 'turn:delta', payload: expect.objectContaining({ sessionId: 'chat' }) }),
  ]);
});
