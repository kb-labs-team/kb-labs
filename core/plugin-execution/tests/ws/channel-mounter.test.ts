import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { mountWebSocketChannels } from '../../src/ws/channel-mounter.js';
import type { ExecutionBackend } from '../../src/types.js';
import type { IPlatformAdapters } from '@kb-labs/core-platform';

// case: S-364.25
it('binds verified identity to WebSocket descriptors and ignores spoofed tenant headers', async () => {
  const server = Fastify();
  let descriptor: unknown;
  const backend = {
    async execute(request: { descriptor: unknown }) {
      descriptor = request.descriptor;
      return { ok: true, data: undefined, executionTimeMs: 1 };
    },
  } as unknown as ExecutionBackend;
  const hostPlatform = { setAdapter() {} } as unknown as IPlatformAdapters & { setAdapter(key: string, instance: unknown): void };
  const mounted = await mountWebSocketChannels(server, {
    schema: 'kb.plugin/3', id: '@kb-labs/test', version: '1.0.0',
    ws: { channels: [{ path: '/session/:sessionId', handler: './stream.js#default' }] },
  }, {
    backend, hostPlatform, pluginRoot: '/plugin', workspaceRoot: '/workspace', basePath: '/ws',
    resolveIdentity: () => ({ projectId: 'project', tenantId: 'verified', permissions: [] }),
  });
  expect(mounted).toEqual({ mounted: 1, errors: [] });
  await server.ready();
  const socket = await server.injectWS('/ws/session/chat', { headers: { 'x-tenant-id': 'spoofed' } });
  try {
    expect(descriptor).toMatchObject({
      projectId: 'project', tenantId: 'verified', hostContext: { tenantId: 'verified' },
    });
  } finally { socket.terminate(); await server.close(); }
});

// case: S-364.25
it('relays only scoped frames after connect returns and releases the listener on close', async () => {
  const { withTransientEventBus } = await import('@kb-labs/core-platform');
  const { webSocketFrameTopic } = await import('@kb-labs/plugin-contracts');
  const server = Fastify();
  const backend = {
    execute: async () => ({ ok: true, data: undefined, executionTimeMs: 1 }),
  } as unknown as ExecutionBackend;
  const eventBus = withTransientEventBus({ subscribe: () => () => {}, publish: async () => {} });
  const hostPlatform = { eventBus, setAdapter() {} } as unknown as IPlatformAdapters & { setAdapter(key: string, instance: unknown): void };
  const path = '/session/:sessionId';
  const pluginId = '@kb-labs/test';
  await mountWebSocketChannels(server, {
    schema: 'kb.plugin/3', id: pluginId, version: '1.0.0',
    permissions: { platform: { events: { subscribe: ['transient.ws.%40kb-labs%2Ftest.*'] } } },
    ws: { channels: [{ path, handler: './stream.js#default', frameKeyParam: 'sessionId' }] },
  }, {
    backend, hostPlatform, pluginRoot: '/plugin', workspaceRoot: '/workspace', basePath: '/ws',
    resolveIdentity: () => ({ projectId: 'project', tenantId: 'verified', permissions: [] }),
  });
  await server.ready();
  const socket = await server.injectWS('/ws/session/chat');
  const frames: unknown[] = [];
  socket.on('message', data => frames.push(JSON.parse(data.toString())));
  const publish = async (projectId: string, key: string, type: string) => {
    const topic = webSocketFrameTopic({ tenantId: 'verified', projectId, pluginId }, path, key);
    await eventBus.publish(topic, [{ type, timestamp: 1 }]);
  };
  try {
    await publish('project-b', 'chat', 'other-project');
    await publish('project', 'other', 'other-chat');
    await publish('project', 'chat', 'turn:delta');
    await publish('project', 'chat', 'run:completed');
    await vi.waitFor(() => expect(frames).toEqual([{ type: 'turn:delta', timestamp: 1 }, { type: 'run:completed', timestamp: 1 }]));
    socket.close();
    await new Promise<void>(resolve => socket.once('close', () => resolve()));
    await publish('project', 'chat', 'late');
    expect(frames).toHaveLength(2);
  } finally { socket.terminate(); await server.close(); }
});
