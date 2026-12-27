import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { SerializableValue } from '@kb-labs/core-platform/serializable';
import { IPC_PROTOCOL_VERSION, deserialize, serialize } from '@kb-labs/core-platform/serializable';
import { UnixSocketServer } from '../ipc/unix-socket-server';
import { PlatformRPCDispatcher } from '../ipc/platform-rpc-dispatcher';
import { resolveIPCMethod } from '../ipc/adapter-route';
import { BulkTransferHelper } from '../transport/bulk-transfer';

interface MockEventBus {
  subscribe: ReturnType<typeof vi.fn<(topic: string, handler: (payload: unknown) => Promise<void> | void) => () => void>>;
  publish: ReturnType<typeof vi.fn<(topic: string, payload: unknown) => Promise<void>>>;
}

function createMockPlatform() {
  const listeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>();
  const eventBus: MockEventBus = {
    subscribe: vi.fn((topic: string, handler: (payload: unknown) => Promise<void> | void) => {
      const set = listeners.get(topic) ?? new Set();
      set.add(handler);
      listeners.set(topic, set);
      return () => {
        set.delete(handler);
      };
    }),
    publish: vi.fn(async (topic: string, payload: unknown) => {
      for (const handler of listeners.get(topic) ?? []) {
        await handler(payload);
      }
    }),
  };

  const cache = {
    get: vi.fn().mockResolvedValue('cached-value'),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    zadd: vi.fn().mockResolvedValue(undefined),
    zrangebyscore: vi.fn().mockResolvedValue([]),
    zrem: vi.fn().mockResolvedValue(undefined),
    setIfNotExists: vi.fn().mockResolvedValue(true),
  };

  const storage = {
    read: vi.fn().mockResolvedValue('secret-content'),
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(true),
    list: vi.fn().mockResolvedValue([]),
  };

  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  };

  const llm = {
    complete: vi.fn(),
  };

  const platform = {
    logger,
    cache,
    storage,
    eventBus,
    llm,
  } as unknown as IPlatformAdapters;

  return { platform, cache, storage, eventBus, llm, logger };
}

function sendAndReceive(socket: net.Socket, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (data: Buffer | string) => {
      buffer += data.toString('utf8');
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex !== -1) {
        socket.off('data', onData);
        socket.off('error', onError);
        resolve(JSON.parse(buffer.slice(0, newlineIndex)) as Record<string, unknown>);
      }
    };
    const onError = (err: Error) => {
      socket.off('data', onData);
      reject(err);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.write(JSON.stringify(payload) + '\n', 'utf8');
  });
}

async function connectSocket(socketPath: string): Promise<net.Socket> {
  const client = net.createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    client.once('connect', resolve);
    client.once('error', reject);
  });
  return client;
}

describe('S-384.3 IPC security hardening', () => {
  const cleanupDirs: string[] = [];
  const servers: UnixSocketServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      if (s.isStarted()) {
        await s.close();
      }
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempSocketPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ipc-sec-'));
    cleanupDirs.push(dir);
    return path.join(dir, 'ipc.sock');
  }

  it('creates the Unix socket with mode 0o600 and custom parent dir with mode 0o700', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ipc-dir-'));
    cleanupDirs.push(baseDir);
    const nestedDir = path.join(baseDir, 'private-ipc');
    const socketPath = path.join(nestedDir, 'ipc.sock');

    const { platform } = createMockPlatform();
    const server = new UnixSocketServer(platform, { socketPath });
    servers.push(server);
    await server.start();

    if (process.platform !== 'win32') {
      expect(fs.statSync(nestedDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    }
  });

  it('auto-generates a non-empty auth token when requireAuth is true', () => {
    const { platform } = createMockPlatform();
    const socketPath = makeTempSocketPath();

    const defaultServer = new UnixSocketServer(platform, { socketPath });
    expect(defaultServer.getAuthToken()).toBeUndefined();

    const securedServer = new UnixSocketServer(platform, { socketPath, requireAuth: true });
    const token = securedServer.getAuthToken();
    expect(typeof token).toBe('string');
    expect((token ?? '').length).toBeGreaterThanOrEqual(32);
  });

  it('enforces authToken on adapter:call', async () => {
    const socketPath = makeTempSocketPath();
    const authToken = 'expected-secret-token-value';
    const { platform, cache } = createMockPlatform();

    const server = new UnixSocketServer(platform, { socketPath, authToken });
    servers.push(server);
    await server.start();

    const client = await connectSocket(socketPath);
    try {
      const missingRes = await sendAndReceive(client, {
        type: 'adapter:call',
        requestId: 'call-missing',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
      });
      expect(missingRes.error).toBeDefined();
      expect(cache.get).not.toHaveBeenCalled();

      const wrongRes = await sendAndReceive(client, {
        type: 'adapter:call',
        requestId: 'call-wrong',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
        context: { authToken: 'wrong-token' },
      });
      expect(wrongRes.error).toBeDefined();
      expect(cache.get).not.toHaveBeenCalled();

      const okRes = await sendAndReceive(client, {
        type: 'adapter:call',
        requestId: 'call-ok',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'cache',
        method: 'get',
        args: [serialize('k')],
        context: { authToken },
      });
      expect(okRes.error).toBeUndefined();
      expect(deserialize(okRes.result as SerializableValue)).toBe('cached-value');
      expect(cache.get).toHaveBeenCalledWith('k');
    } finally {
      client.end();
    }
  });

  it('enforces authToken on adapter:cancel', async () => {
    const socketPath = makeTempSocketPath();
    const authToken = 'cancel-secret-token';
    const { platform, llm } = createMockPlatform();

    let capturedSignal: AbortSignal | undefined;
    let resolveCall: ((value: unknown) => void) | undefined;
    llm.complete.mockImplementation((_prompt: string, options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      return new Promise((resolve, reject) => {
        resolveCall = resolve;
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    });

    const server = new UnixSocketServer(platform, { socketPath, authToken });
    servers.push(server);
    await server.start();

    const client = await connectSocket(socketPath);
    try {
      const responsePromise = new Promise<Record<string, unknown>>((resolve) => {
        let buffer = '';
        client.on('data', (data) => {
          buffer += data.toString('utf8');
          const nl = buffer.indexOf('\n');
          if (nl !== -1) {
            resolve(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
          }
        });
      });

      client.write(JSON.stringify({
        type: 'adapter:call',
        requestId: 'llm-inflight',
        version: IPC_PROTOCOL_VERSION,
        adapter: 'llm',
        method: 'complete',
        args: [serialize('hello'), serialize({})],
        context: { authToken },
      }) + '\n', 'utf8');

      // Wait until the call starts
      const deadline = Date.now() + 1000;
      while (!capturedSignal && Date.now() < deadline) {
        await new Promise((r) => { setTimeout(r, 5); });
      }
      expect(capturedSignal).toBeDefined();

      // Unauthorized cancels must be ignored
      client.write(JSON.stringify({
        type: 'adapter:cancel',
        requestId: 'llm-inflight',
      }) + '\n', 'utf8');
      client.write(JSON.stringify({
        type: 'adapter:cancel',
        requestId: 'llm-inflight',
        context: { authToken: 'invalid-token' },
      }) + '\n', 'utf8');

      await new Promise((r) => { setTimeout(r, 25); });
      expect(capturedSignal?.aborted).toBe(false);

      // Authorized cancel must abort the request
      client.write(JSON.stringify({
        type: 'adapter:cancel',
        requestId: 'llm-inflight',
        context: { authToken },
      }) + '\n', 'utf8');

      const response = await responsePromise;
      expect(capturedSignal?.aborted).toBe(true);
      expect(response.error).toBeDefined();
      resolveCall?.('unused');
    } finally {
      client.end();
    }
  });

  it('enforces authToken on eventbus:subscribe and eventbus:unsubscribe', async () => {
    const socketPath = makeTempSocketPath();
    const authToken = 'eventbus-secret-token';
    const { platform, eventBus } = createMockPlatform();

    const server = new UnixSocketServer(platform, { socketPath, authToken });
    servers.push(server);
    await server.start();

    const client = await connectSocket(socketPath);
    try {
      client.write(JSON.stringify({
        type: 'eventbus:subscribe',
        subscriptionId: 'sub-missing',
        topic: 'audit.test',
      }) + '\n', 'utf8');
      client.write(JSON.stringify({
        type: 'eventbus:subscribe',
        subscriptionId: 'sub-invalid',
        topic: 'audit.test',
        context: { authToken: 'wrong' },
      }) + '\n', 'utf8');

      await new Promise((r) => { setTimeout(r, 25); });
      expect(eventBus.subscribe).not.toHaveBeenCalled();

      const pushPromise = new Promise<Record<string, unknown>>((resolve) => {
        let buffer = '';
        client.on('data', (data) => {
          buffer += data.toString('utf8');
          const nl = buffer.indexOf('\n');
          if (nl !== -1) {
            resolve(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
          }
        });
      });

      client.write(JSON.stringify({
        type: 'eventbus:subscribe',
        subscriptionId: 'sub-valid',
        topic: 'audit.test',
        context: { authToken },
      }) + '\n', 'utf8');

      const deadline = Date.now() + 1000;
      while (eventBus.subscribe.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((r) => { setTimeout(r, 5); });
      }
      expect(eventBus.subscribe).toHaveBeenCalledTimes(1);

      // Unauthorized unsubscribe must NOT remove valid subscription
      client.write(JSON.stringify({
        type: 'eventbus:unsubscribe',
        subscriptionId: 'sub-valid',
        context: { authToken: 'wrong' },
      }) + '\n', 'utf8');
      await new Promise((r) => { setTimeout(r, 20); });

      await eventBus.publish('audit.test', { ok: true });
      const pushed = await pushPromise;
      expect(pushed.type).toBe('eventbus:push');
      expect(pushed.subscriptionId).toBe('sub-valid');
      expect(deserialize(pushed.payload as SerializableValue)).toEqual({ ok: true });
    } finally {
      client.end();
    }
  });

  it('enforces host-side allowedAdapters in PlatformRPCDispatcher even if child spoofs permissions', async () => {
    const { platform, cache, storage, eventBus } = createMockPlatform();
    const sent: Array<Record<string, unknown>> = [];
    const dispatcher = new PlatformRPCDispatcher(
      platform,
      (msg) => { sent.push(msg); },
      { allowedAdapters: ['cache'] },
    );

    // Child spoofs storage permission — host allowlist must deny it
    await dispatcher.dispatch({
      type: 'adapter:call',
      requestId: 'spoof-storage',
      version: IPC_PROTOCOL_VERSION,
      adapter: 'storage',
      method: 'read',
      args: [serialize('secret.txt')],
      context: {
        permissions: {
          adapters: ['storage', 'cache'],
        },
      },
    });
    expect(storage.read).not.toHaveBeenCalled();
    expect(sent[0]?.error).toBeDefined();

    // Allowed adapter succeeds
    await dispatcher.dispatch({
      type: 'adapter:call',
      requestId: 'allow-cache',
      version: IPC_PROTOCOL_VERSION,
      adapter: 'cache',
      method: 'get',
      args: [serialize('k')],
      context: {
        permissions: {
          adapters: ['storage', 'cache'],
        },
      },
    });
    expect(cache.get).toHaveBeenCalledWith('k');
    expect(sent[1]?.error).toBeUndefined();

    // Child's own narrower permission list is still enforced
    await dispatcher.dispatch({
      type: 'adapter:call',
      requestId: 'child-deny-cache',
      version: IPC_PROTOCOL_VERSION,
      adapter: 'cache',
      method: 'get',
      args: [serialize('k2')],
      context: {
        permissions: {
          adapters: ['storage'],
        },
      },
    });
    expect(cache.get).toHaveBeenCalledTimes(1);
    expect(sent[2]?.error).toBeDefined();

    // eventbus:subscribe must be ignored when host allowlist excludes 'eventBus'
    await dispatcher.dispatch({
      type: 'eventbus:subscribe',
      subscriptionId: 'sub-denied',
      topic: 'internal.topic',
    });
    expect(eventBus.subscribe).not.toHaveBeenCalled();

    dispatcher.close();
  });

  it('allows eventbus:subscribe when host allowlist includes eventBus', async () => {
    const { platform, eventBus } = createMockPlatform();
    const sent: Array<Record<string, unknown>> = [];
    const dispatcher = new PlatformRPCDispatcher(
      platform,
      (msg) => { sent.push(msg); },
      { allowedAdapters: ['eventBus'] },
    );

    await dispatcher.dispatch({
      type: 'eventbus:subscribe',
      subscriptionId: 'sub-allowed',
      topic: 'allowed.topic',
    });
    expect(eventBus.subscribe).toHaveBeenCalledTimes(1);

    await eventBus.publish('allowed.topic', { hello: 'world' });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.type).toBe('eventbus:push');

    dispatcher.close();
  });

  it('denies all adapters and eventbus:subscribe when host allowlist is empty', async () => {
    const { platform, cache, eventBus } = createMockPlatform();
    const sent: Array<Record<string, unknown>> = [];
    const dispatcher = new PlatformRPCDispatcher(
      platform,
      (msg) => { sent.push(msg); },
      { allowedAdapters: [] },
    );

    await dispatcher.dispatch({
      type: 'adapter:call',
      requestId: 'empty-allowlist',
      version: IPC_PROTOCOL_VERSION,
      adapter: 'cache',
      method: 'get',
      args: [serialize('k')],
      context: {
        permissions: { adapters: ['cache'] },
      },
    });
    expect(cache.get).not.toHaveBeenCalled();
    expect(sent[0]?.error).toBeDefined();

    await dispatcher.dispatch({
      type: 'eventbus:subscribe',
      subscriptionId: 'sub-empty',
      topic: 'any.topic',
    });
    expect(eventBus.subscribe).not.toHaveBeenCalled();

    dispatcher.close();
  });

  // case: S-384.3
  it('rejects BulkTransfer file reads and unlinks outside the private bulk temp dir or via symlinks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-bulk-sec-'));
    cleanupDirs.push(dir);
    const victimFile = path.join(dir, 'secret.json');
    fs.writeFileSync(victimFile, JSON.stringify({ secret: 'top-secret' }), 'utf8');

    const bulkStyleOutside = path.join(dir, 'bulk-12345-abcdef123456.json');
    fs.writeFileSync(bulkStyleOutside, JSON.stringify({ leaked: true }), 'utf8');

    await expect(
      BulkTransferHelper.deserialize({ type: 'file', payload: victimFile }),
    ).rejects.toThrow(/disallowed filename/i);
    expect(fs.existsSync(victimFile)).toBe(true);

    await expect(
      BulkTransferHelper.deserialize({ type: 'file', payload: bulkStyleOutside }),
    ).rejects.toThrow(/outside allowed temp directory/i);
    expect(fs.existsSync(bulkStyleOutside)).toBe(true);

    const privateDir = BulkTransferHelper.getDefaultTempDir();
    const linkName = path.join(privateDir, 'bulk-99999-abcdef1234567890.json');
    fs.symlinkSync(victimFile, linkName);
    try {
      await expect(
        BulkTransferHelper.deserialize({ type: 'file', payload: linkName }),
      ).rejects.toThrow(/symlink|non-regular/i);
      expect(fs.existsSync(victimFile)).toBe(true);
    } finally {
      fs.unlinkSync(linkName);
    }

    // Valid round-trip inside private dir succeeds and cleans up
    const transfer = await BulkTransferHelper.serialize({ payload: 'x'.repeat(32) }, { maxInlineSize: 1 });
    expect(transfer.type).toBe('file');
    expect(path.dirname(transfer.payload)).toBe(privateDir);
    const mode = fs.statSync(transfer.payload).mode & 0o777;
    expect(mode).toBe(0o600);
    await expect(BulkTransferHelper.deserialize(transfer)).resolves.toEqual({ payload: 'x'.repeat(32) });
    expect(fs.existsSync(transfer.payload)).toBe(false);
  });

  // case: S-384.6
  it('blocks Object.prototype and undocumented IPC methods while keeping class and Proxy adapters intact', async () => {
    const { platform, cache, storage, llm } = createMockPlatform();
    const forbidden = [
      'constructor',
      '__proto__',
      'prototype',
      '__defineGetter__',
      '__defineSetter__',
      '__lookupGetter__',
      '__lookupSetter__',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ];

    for (const method of forbidden) {
      expect(() => resolveIPCMethod('cache', cache, method)).toThrow(/not exposed/i);
      expect(() => resolveIPCMethod('storage', storage, method)).toThrow(/not exposed/i);
      expect(() => resolveIPCMethod('llm', llm, method)).toThrow(/not exposed/i);
    }

    expect(() => resolveIPCMethod('cache', cache, 'undocumentedMethod')).toThrow(/not exposed/i);

    class SubclassLLM {
      complete(prompt: string): string {
        return `ok:${prompt}`;
      }
    }
    const subclassAdapter = new SubclassLLM();
    expect(resolveIPCMethod('llm', subclassAdapter, 'complete').call(subclassAdapter, 'hi')).toBe('ok:hi');

    const deniedProxy = new Proxy({} as object, {
      get(_target, prop) {
        throw new Error(`Denied access to ${String(prop)}`);
      },
    });
    expect(() => resolveIPCMethod('cache', deniedProxy, 'get')).toThrow(/Denied access to get/);
    expect(() => resolveIPCMethod('cache', deniedProxy, 'constructor')).toThrow(/not exposed/i);

    const sent: Array<Record<string, unknown>> = [];
    const dispatcher = new PlatformRPCDispatcher(
      platform,
      (msg) => { sent.push(msg); },
      { allowedAdapters: ['cache'] },
    );

    await dispatcher.dispatch({
      type: 'adapter:call',
      requestId: 'proto-attack',
      version: IPC_PROTOCOL_VERSION,
      adapter: 'cache',
      method: 'constructor',
      args: [serialize('{"__proto__":{"polluted":true}}')],
      context: {
        permissions: { adapters: ['cache'] },
      },
    });
    expect(sent[0]?.error).toBeDefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    dispatcher.close();
  });
});
