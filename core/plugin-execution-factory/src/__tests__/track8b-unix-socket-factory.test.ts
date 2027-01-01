import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PlatformServices, PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { IPC_PROTOCOL_VERSION, deserialize, serialize } from '@kb-labs/core-platform/serializable';
import { UnixSocketTransport } from '@kb-labs/core-ipc';
import { WorkerPoolBackend } from '../backends/worker-pool/backend.js';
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

  it('keeps per-execution UnixSocket session tokens alive across waitUntil background work and concurrent requests on a 1-worker pool', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'kb-waituntil-worker-'));
    const handlerFile = join(tmpDir, 'handler.mjs');
    writeFileSync(
      handlerFile,
      `
export default {
  async execute(ctx, input) {
    if (input.mode === 'bg') {
      const p = new Promise((resolve) => setTimeout(resolve, 120)).then(async () => {
        await ctx.platform.cache.set('bg-key', 'bg-ok');
        await ctx.platform.cache.set('bg-done', 'true');
      });
      ctx.api?.lifecycle?.waitUntil?.(p);
      return { status: 'started' };
    }
    await ctx.platform.cache.set('fg-key', 'fg-ok');
    return { status: 'fg-done' };
  }
};
`,
      'utf8',
    );

    const platform = createPlatform();
    (platform as unknown as { getAdapter: () => undefined }).getAdapter = () => undefined;
    const store = new Map<string, unknown>();
    (platform.cache.set as ReturnType<typeof vi.fn>).mockImplementation(async (k: string, v: unknown) => {
      store.set(k, v);
    });
    (platform.cache.get as ReturnType<typeof vi.fn>).mockImplementation(async (k: string) => store.get(k) ?? null);

    const capturedTokens: string[] = [];
    const endedTokens: string[] = [];
    const trackingFactory = new UnixSocketPlatformTransportFactory();
    const origBegin = trackingFactory.beginExecution.bind(trackingFactory);
    const origEnd = trackingFactory.endExecution.bind(trackingFactory);
    trackingFactory.beginExecution = (descriptor) => {
      const tok = origBegin(descriptor);
      if (tok) { capturedTokens.push(tok); }
      return tok;
    };
    trackingFactory.endExecution = (tok) => {
      endedTokens.push(tok);
      origEnd(tok);
    };

    const workerScript = fileURLToPath(new URL('../../dist/backends/worker-pool/worker-script.js', import.meta.url));
    const backend = new WorkerPoolBackend({
      platform,
      platformTransport: trackingFactory,
      workerScript,
      min: 1,
      max: 1,
      maxRequestsPerWorker: 1, // ensure shouldRecycle respects activeBackgroundExecutions
    });

    const baseDescriptor = (requestId: string): PluginContextDescriptor => ({
      hostType: 'rest',
      pluginId: 'plugin-bg',
      pluginVersion: '1.0.0',
      requestId,
      mode: 'secured',
      tenantId: 'tenant-bg',
      projectId: 'proj-bg',
      userId: 'alice',
      permissions: { platform: { cache: true } },
      hostContext: { host: 'rest', method: 'POST', path: '/run', requestId, traceId: `t-${requestId}`, securedMode: true },
    });

    try {
      await backend.start();
      const res1 = await backend.execute({
        executionId: 'exec-bg-1',
        descriptor: baseDescriptor('req-bg-1'),
        pluginRoot: tmpDir,
        handlerRef: './handler.mjs',
        input: { mode: 'bg' },
        workspace: { type: 'local', cwd: tmpDir },
      });
      expect(res1.ok, res1.ok ? undefined : JSON.stringify(res1.error)).toBe(true);
      expect(res1.data).toEqual({ status: 'started' });
      const bgToken = capturedTokens[0];
      expect(bgToken).toBeTruthy();
      expect(endedTokens).not.toContain(bgToken);

      // Run a second request on the SAME 1-worker pool while Request 1's waitUntil is in flight.
      const res2 = await backend.execute({
        executionId: 'exec-fg-2',
        descriptor: baseDescriptor('req-fg-2'),
        pluginRoot: tmpDir,
        handlerRef: './handler.mjs',
        input: { mode: 'fg' },
        workspace: { type: 'local', cwd: tmpDir },
      });
      expect(res2.ok, res2.ok ? undefined : JSON.stringify(res2.error)).toBe(true);
      expect(res2.data).toEqual({ status: 'fg-done' });

      // Wait for Request 1's background work to complete and revoke its token.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !endedTokens.includes(bgToken!)) {
        await new Promise<void>((r) => {
          setTimeout(r, 25);
        });
      }

      expect(store.get('v1/t:tenant-bg/p:proj-bg/pl:plugin-bg/fg-key')).toBe('fg-ok');
      expect(store.get('v1/t:tenant-bg/p:proj-bg/pl:plugin-bg/bg-key')).toBe('bg-ok');
      expect(store.get('v1/t:tenant-bg/p:proj-bg/pl:plugin-bg/bg-done')).toBe('true');
      expect(endedTokens).toContain(bgToken);

      // Verify Request 1's session token is revoked after backgroundComplete.
      const socketPath = trackingFactory.getChildEnv().KB_PLATFORM_SOCKET_PATH;
      const probe = new UnixSocketTransport({ socketPath, autoReconnect: false, authToken: bgToken });
      try {
        const after = await probe.send({
          type: 'adapter:call',
          requestId: 'after-bg-end',
          version: IPC_PROTOCOL_VERSION,
          adapter: 'cache',
          method: 'get',
          args: [serialize('bg-key')],
        });
        expect(after.error?.message).toMatch(/Unauthorized/);
      } finally {
        await probe.close();
      }
    } finally {
      await backend.shutdown();
      await trackingFactory.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);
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
