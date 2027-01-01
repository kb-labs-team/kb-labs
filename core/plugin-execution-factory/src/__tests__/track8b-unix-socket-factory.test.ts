import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformServices, PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { IPC_PROTOCOL_VERSION, deserialize, serialize } from '@kb-labs/core-platform/serializable';
import { UnixSocketTransport } from '@kb-labs/core-ipc';
import { UnixSocketPlatformTransportFactory } from '../platform-transport/unix-socket-factory.js';

function createPlatform(): PlatformServices {
  const store = new Map<string, unknown>();
  return {
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      child: vi.fn(function (this: unknown) { return this; }),
    } as unknown as PlatformServices['logger'],
    cache: {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: unknown) => { store.set(k, v); }),
      delete: vi.fn(async (k: string) => { store.delete(k); }),
      clear: vi.fn(async () => { store.clear(); }),
      zadd: vi.fn(async () => {}),
      zrangebyscore: vi.fn(async () => []),
      zrem: vi.fn(async () => {}),
      setIfNotExists: vi.fn(async () => true),
    },
  } as unknown as PlatformServices;
}

describe('Track 8B UnixSocketPlatformTransportFactory session isolation', () => {
  let factory: UnixSocketPlatformTransportFactory | undefined;

  afterEach(async () => {
    if (factory) {
      await factory.dispose();
      factory = undefined;
    }
  });

  it('omits KB_PLATFORM_SOCKET_TOKEN from child env and scopes calls per execution session', async () => {
    const platform = createPlatform();
    factory = new UnixSocketPlatformTransportFactory();
    await factory.init(platform);

    const env = factory.getChildEnv();
    expect(Object.keys(env)).toEqual(['KB_PLATFORM_SOCKET_PATH']);
    expect(env.KB_PLATFORM_SOCKET_TOKEN).toBeUndefined();

    const descriptor: PluginContextDescriptor = {
      hostType: 'rest',
      pluginId: 'plugin-a',
      pluginVersion: '1.0.0',
      requestId: 'req-1',
      mode: 'secured',
      tenantId: 'tenant-a',
      projectId: 'proj-a',
      userId: 'alice',
      permissions: { platform: { cache: true } },
      hostContext: { host: 'rest', method: 'GET', path: '/x', requestId: 'req-1', traceId: 't-1', securedMode: true },
    };

    const token = factory.beginExecution(descriptor);
    expect(typeof token).toBe('string');
    expect(token!.length).toBeGreaterThan(0);

    const transport = new UnixSocketTransport({ socketPath: env.KB_PLATFORM_SOCKET_PATH, autoReconnect: false });
    try {
      // Without token: denied
      const unauth = await transport.send({
        type: 'adapter:call',
        requestId: 'no-tok',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(unauth.error?.message).toMatch(/Unauthorized/);

      // With execution token: prefixed to execution scope
      transport.setAuthToken(token);
      const setRes = await transport.send({
        type: 'adapter:call',
        requestId: 'set-1',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'set',
        args: [serialize('k'), serialize('v')],
      });
      expect(setRes.error).toBeUndefined();
      expect(platform.cache.set).toHaveBeenCalledWith(
        'v1/t:tenant-a/p:proj-a/pl:plugin-a/k',
        'v',
        undefined,
      );

      const getRes = await transport.send({
        type: 'adapter:call',
        requestId: 'get-1',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(deserialize(getRes.result!)).toBe('v');

      // Disallowed adapter rejected
      const deniedStorage = await transport.send({
        type: 'adapter:call',
        requestId: 'deny-storage',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'storage',
        method: 'read',
        args: [serialize('/x')],
      });
      expect(deniedStorage.error?.message).toContain('not allowed by execution session');

      // After endExecution, token is revoked
      factory.endExecution(token!);
      const afterEnd = await transport.send({
        type: 'adapter:call',
        requestId: 'after-end',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(afterEnd.error?.message).toMatch(/Unauthorized/);
    } finally {
      await transport.close();
    }
  });
});

// case: S-364.25
it('keeps worker frame publications within the registered project and releases subscriptions with the run', async () => {
  const { webSocketFrameTopic } = await import('@kb-labs/plugin-contracts');
  const { withTransientEventBus } = await import('@kb-labs/core-platform');
  const platform = createPlatform();
  const factory = new UnixSocketPlatformTransportFactory();
  await factory.init(platform);
  const scope = { pluginId: 'agent', projectId: 'a', tenantId: 'team' };
  const topic = webSocketFrameTopic(scope, '/session/:id', 'chat');
  const token = factory.beginExecution({
    ...scope, hostType: 'rest', pluginVersion: '1.0.0', requestId: 'run', userId: 'user', mode: 'secured',
    permissions: { platform: { events: { publish: ['transient.ws.agent.*'], subscribe: ['transient.ws.agent.*'] } } },
    hostContext: { host: 'rest', method: 'POST', path: '/run', requestId: 'run', traceId: 'trace' },
  });
  const transport = new UnixSocketTransport({ socketPath: factory.getChildEnv().KB_PLATFORM_SOCKET_PATH, autoReconnect: false });
  transport.setAuthToken(token);
  const publish = (name: string) => transport.send({
    type: 'adapter:call', requestId: 'publish', version: IPC_PROTOCOL_VERSION, adapter: 'eventBus',
    method: 'publish', args: [serialize(name), serialize([])],
  });
  try {
    expect((await publish(topic)).error).toBeUndefined();
    expect((await publish(webSocketFrameTopic({ ...scope, projectId: 'b' }, '/session/:id', 'chat'))).error?.message).toContain('not allowed');
    expect((await publish('transient.unrelated')).error?.message).toContain('not allowed');
    const onPush = vi.fn();
    transport.onPushMessage(onPush);
    transport.sendMessage({ type: 'eventbus:subscribe', subscriptionId: 'reader', topic });
    await vi.waitFor(async () => {
      await publish(topic);
      expect(onPush).toHaveBeenCalled();
    });
    factory.endExecution(token!);
    onPush.mockClear();
    await withTransientEventBus(platform.eventBus).publish(topic, []);
    // A round trip fences any prior eventbus:push bytes on this socket.
    await publish(topic);
    expect(onPush).not.toHaveBeenCalled();
  } finally {
    await transport.close();
    await factory.dispose();
  }
});
