import Fastify from 'fastify';
import { expect, it } from 'vitest';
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
