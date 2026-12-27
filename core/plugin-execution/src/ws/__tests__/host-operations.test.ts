import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { ConnectionRegistry } from '../connection-registry.js';

describe('WebSocket host operations', () => {
  it('routes send, broadcast, targeted send, and close through the host registry', async () => {
    const registry = new ConnectionRegistry();
    const current = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const other = { readyState: 1, send: vi.fn(), close: vi.fn() };
    registry.register({ connectionId: 'current', channelPath: '/live', socket: current as unknown as WebSocket, metadata: {} });
    registry.register({ connectionId: 'other', channelPath: '/live', socket: other as unknown as WebSocket, metadata: {} });

    const first = { type: 'first', timestamp: 1 };
    const broadcast = { type: 'broadcast', timestamp: 2 };
    const targeted = { type: 'targeted', timestamp: 3 };

    await registry.hostOperations.send('current', first);
    await registry.hostOperations.broadcast('current', broadcast);
    await registry.hostOperations.broadcast('current', { type: 'self', timestamp: 3 }, false);
    await registry.hostOperations.sendTo('current', ['other'], targeted);
    await expect(registry.hostOperations.getConnectionId('current')).resolves.toBe('current');
    await registry.hostOperations.close('current', 4001, 'fixture complete');

    expect(current.send.mock.calls.map(([frame]) => JSON.parse(frame as string))).toEqual([first, { type: 'self', timestamp: 3 }]);
    expect(other.send.mock.calls.map(([frame]) => JSON.parse(frame as string))).toEqual([
      broadcast,
      { type: 'self', timestamp: 3 },
      targeted,
    ]);
    expect(current.close).toHaveBeenCalledWith(4001, 'fixture complete');
    expect(registry.getConnection('current')).toBeUndefined();
  });

  it.each(['unknown', 'closed'])('returns a catalogued error for a %s connection', async (state) => {
    const registry = new ConnectionRegistry();
    const socket = { readyState: state === 'closed' ? 3 : 1, send: vi.fn(), close: vi.fn() } as unknown as WebSocket;
    if (state === 'closed') {
      registry.register({ connectionId: 'connection', channelPath: '/live', socket, metadata: {} });
    }

    await expect(registry.hostOperations.send('connection', { type: 'late', timestamp: 1 })).rejects.toMatchObject({
      name: 'ErrorEnvelopeError',
      envelope: {
        code: 'KB_RUNTIME_WS_CONNECTION_UNAVAILABLE',
        hint: expect.any(String),
      },
    });
  });

  // case: S-381.7
  it('isolates broadcast and sendTo strictly by (pluginId, tenantId, projectId, channelPath)', async () => {
    const registry = new ConnectionRegistry();
    const makeSocket = () => ({ readyState: 1, send: vi.fn(), close: vi.fn() });
    const a1 = makeSocket();
    const a2 = makeSocket();
    const b1 = makeSocket();
    const t2 = makeSocket();
    const p2 = makeSocket();

    registry.register({
      connectionId: 'conn-a1',
      channelPath: '/live',
      pluginId: '@kb-labs/plugin-a',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      socket: a1 as unknown as WebSocket,
      metadata: {},
    });
    registry.register({
      connectionId: 'conn-a2',
      channelPath: '/live',
      pluginId: '@kb-labs/plugin-a',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      socket: a2 as unknown as WebSocket,
      metadata: {},
    });
    registry.register({
      connectionId: 'conn-b1',
      channelPath: '/live',
      pluginId: '@kb-labs/plugin-b',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      socket: b1 as unknown as WebSocket,
      metadata: {},
    });
    registry.register({
      connectionId: 'conn-t2',
      channelPath: '/live',
      pluginId: '@kb-labs/plugin-a',
      tenantId: 'tenant-2',
      projectId: 'proj-1',
      socket: t2 as unknown as WebSocket,
      metadata: {},
    });
    registry.register({
      connectionId: 'conn-p2',
      channelPath: '/live',
      pluginId: '@kb-labs/plugin-a',
      tenantId: 'tenant-1',
      projectId: 'proj-2',
      socket: p2 as unknown as WebSocket,
      metadata: {},
    });

    await registry.hostOperations.broadcast('conn-a1', { type: 'broadcast', timestamp: 1 });
    expect(a2.send).toHaveBeenCalledTimes(1);
    expect(a1.send).not.toHaveBeenCalled();
    expect(b1.send).not.toHaveBeenCalled();
    expect(t2.send).not.toHaveBeenCalled();
    expect(p2.send).not.toHaveBeenCalled();

    a2.send.mockClear();
    await registry.hostOperations.sendTo('conn-a1', ['conn-a2', 'conn-b1', 'conn-t2', 'conn-p2'], {
      type: 'targeted',
      timestamp: 2,
    });
    expect(a2.send).toHaveBeenCalledTimes(1);
    expect(b1.send).not.toHaveBeenCalled();
    expect(t2.send).not.toHaveBeenCalled();
    expect(p2.send).not.toHaveBeenCalled();
  });
});
