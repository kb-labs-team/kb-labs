import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@kb-labs/sdk/adapters';

const redisClient = vi.hoisted(() => ({
  constructorCalls: [] as unknown[][],
  listeners: new Map<string, (error: Error) => void>(),
  status: 'ready' as string,
  connect: vi.fn(async () => undefined),
  on: vi.fn((event: string, listener: (error: Error) => void) => {
    redisClient.listeners.set(event, listener);
  }),
  get: vi.fn(async (_key: string): Promise<string | null> => null),
  set: vi.fn(async (..._args: unknown[]) => 'OK'),
  del: vi.fn(async (..._keys: string[]) => 1),
  unlink: vi.fn(async (...keys: string[]) => keys.length),
  scan: vi.fn(async (_cursor: string, ..._args: unknown[]): Promise<[string, string[]]> => ['0', []]),
  keys: vi.fn(async () => {
    throw new Error('KEYS must never be called');
  }),
  flushdb: vi.fn(async () => {
    throw new Error('FLUSHDB must never be called');
  }),
  eval: vi.fn(async (..._args: unknown[]) => 1),
  quit: vi.fn(async () => 'OK'),
  disconnect: vi.fn(() => undefined),
}));

vi.mock('ioredis', () => ({
  default: class {
    get status() {
      return redisClient.status;
    }
    connect = redisClient.connect;
    on = redisClient.on;
    get = redisClient.get;
    set = redisClient.set;
    del = redisClient.del;
    unlink = redisClient.unlink;
    scan = redisClient.scan;
    keys = redisClient.keys;
    flushdb = redisClient.flushdb;
    eval = redisClient.eval;
    quit = redisClient.quit;
    disconnect = redisClient.disconnect;
    constructor(...args: unknown[]) {
      redisClient.constructorCalls.push(args);
    }
  },
}));

import { createAdapter, manifest } from './index.js';

function createMockLogger(): ILogger {
  return {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    fatal: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    child: vi.fn<(...args: Parameters<ILogger['child']>) => ILogger>(),
    flush: vi.fn().mockResolvedValue(undefined),
  } satisfies ILogger;
}

describe('RedisCacheAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    redisClient.constructorCalls.length = 0;
    redisClient.listeners.clear();
    redisClient.status = 'ready';
    redisClient.get.mockResolvedValue(null);
    redisClient.set.mockResolvedValue('OK');
    redisClient.del.mockResolvedValue(1);
    redisClient.unlink.mockImplementation(async (...keys: string[]) => keys.length);
    redisClient.scan.mockResolvedValue(['0', []]);
    redisClient.eval.mockResolvedValue(1);
    redisClient.quit.mockResolvedValue('OK');
    redisClient.disconnect.mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // case: S-211.2, S-211.4
  it('logs connection errors, wraps command failures, and does not latch stale errors onto healthy commands', async () => {
    const logger = createMockLogger();
    const cache = createAdapter({}, { logger });
    const connectionError = new Error('connection lost');

    redisClient.listeners.get('error')?.(connectionError);

    expect(logger.error).toHaveBeenCalledWith(
      'Redis cache connection error',
      connectionError,
      expect.objectContaining({
        adapter: 'redis',
        operation: 'connection',
      }),
    );

    // Subsequent healthy command must NOT fail due to stale pendingConnectionError.
    redisClient.get.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    await expect(cache.get('healthy-key')).resolves.toEqual({ ok: true });

    // An actual failing command is wrapped as a catalogued AdapterOperationError.
    redisClient.get.mockRejectedValueOnce(new Error('stream closed'));
    await expect(cache.get('failing-key')).rejects.toMatchObject({
      code: 'KB_ADAPTER_OPERATION_FAILED',
      slot: 'cache',
      operation: 'get',
    });
  });

  it('uses safe timeout and offline queue defaults and allows overrides', () => {
    createAdapter({ url: 'redis://localhost:6379' });
    expect(redisClient.constructorCalls[0]).toEqual([
      'redis://localhost:6379',
      expect.objectContaining({
        lazyConnect: true,
        connectTimeout: 10_000,
        commandTimeout: 5_000,
        maxRetriesPerRequest: 3,
        enableOfflineQueue: false,
        keyPrefix: 'kb:',
      }),
    ]);

    createAdapter({
      host: 'redis.internal',
      connectTimeout: 2500,
      commandTimeout: 1200,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: true,
    });
    expect(redisClient.constructorCalls[1]).toEqual([
      expect.objectContaining({
        host: 'redis.internal',
        connectTimeout: 2500,
        commandTimeout: 1200,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: true,
      }),
    ]);
  });

  it('connects lazily when status is wait before executing commands', async () => {
    redisClient.status = 'wait';
    const cache = createAdapter({});

    await cache.get('k');

    expect(redisClient.connect).toHaveBeenCalledTimes(1);
    expect(redisClient.get).toHaveBeenCalledWith('k');
  });

  it('clears all keys and pattern keys with prefix-scoped SCAN and chunked UNLINK without double-prefixing', async () => {
    const cache = createAdapter({ keyPrefix: 'app:' });

    // Generate 520 keys across two SCAN pages plus one foreign key.
    const page1 = Array.from({ length: 520 }, (_, i) => `app:item:${i}`);
    redisClient.scan
      .mockResolvedValueOnce(['42', [...page1, 'other:keep']])
      .mockResolvedValueOnce(['0', ['app:item:last']]);

    await cache.clear();

    expect(redisClient.flushdb).not.toHaveBeenCalled();
    expect(redisClient.keys).not.toHaveBeenCalled();
    expect(redisClient.scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'app:*', 'COUNT', 100);
    expect(redisClient.scan).toHaveBeenNthCalledWith(2, '42', 'MATCH', 'app:*', 'COUNT', 100);

    expect(redisClient.unlink).toHaveBeenCalledTimes(3);
    const firstBatch = redisClient.unlink.mock.calls[0]!;
    const secondBatch = redisClient.unlink.mock.calls[1]!;
    const thirdBatch = redisClient.unlink.mock.calls[2]!;
    expect(firstBatch).toHaveLength(500);
    expect(firstBatch[0]).toBe('item:0');
    expect(secondBatch).toHaveLength(20);
    expect(secondBatch[19]).toBe('item:519');
    expect(thirdBatch).toEqual(['item:last']);

    redisClient.scan.mockResolvedValueOnce(['0', ['app:user:1']]);
    await cache.clear('user:*');
    expect(redisClient.scan).toHaveBeenLastCalledWith('0', 'MATCH', 'app:user:*', 'COUNT', 100);
  });

  it('uses SET PX with millisecond precision and validates TTL and undefined values', async () => {
    const cache = createAdapter({});

    await cache.set('k', { a: 1 }, 250);
    expect(redisClient.set).toHaveBeenCalledWith('k', '{"a":1}', 'PX', 250);

    await cache.set('k2', 'hello');
    expect(redisClient.set).toHaveBeenCalledWith('k2', '"hello"');

    await expect(cache.set('k', 'v', 0)).rejects.toThrow(RangeError);
    await expect(cache.set('k', 'v', -10)).rejects.toThrow(RangeError);
    await expect(cache.set('k', 'v', 12.5)).rejects.toThrow(RangeError);
    await expect(cache.set('k', 'v', Number.NaN)).rejects.toThrow(RangeError);
    await expect(cache.set('k', undefined)).rejects.toThrow(TypeError);
    expect(redisClient.set).toHaveBeenCalledTimes(2);
  });

  it('executes atomic CAS operations via Lua eval scripts', async () => {
    const cache = createAdapter({});

    redisClient.eval.mockResolvedValueOnce(1);
    await expect(cache.refreshIfEquals('lock', 'tok-1', 5000)).resolves.toBe(true);
    expect(redisClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('PEXPIRE'),
      1,
      'lock',
      '"tok-1"',
      '5000',
    );

    redisClient.eval.mockResolvedValueOnce(0);
    await expect(cache.refreshIfEquals('lock', 'tok-2')).resolves.toBe(false);
    expect(redisClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('PEXPIRE'),
      1,
      'lock',
      '"tok-2"',
      '',
    );

    redisClient.eval.mockResolvedValueOnce(1);
    await expect(cache.deleteIfEquals('lock', 'tok-1')).resolves.toBe(true);
    expect(redisClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('DEL'),
      1,
      'lock',
      '"tok-1"',
    );

    redisClient.eval.mockResolvedValueOnce(1);
    await expect(cache.replaceIfEquals('lock', 'tok-1', 'tok-2', 3000)).resolves.toBe(true);
    expect(redisClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('KEEPTTL'),
      1,
      'lock',
      '"tok-1"',
      '"tok-2"',
      '3000',
    );

    redisClient.eval.mockResolvedValueOnce(1);
    await expect(cache.replaceIfEquals('lock', 'tok-2', 'tok-3')).resolves.toBe(true);
    expect(redisClient.eval).toHaveBeenLastCalledWith(
      expect.stringContaining('KEEPTTL'),
      1,
      'lock',
      '"tok-2"',
      '"tok-3"',
      '',
    );
  });

  it('makes dispose/close idempotent and falls back to disconnect when quit times out', async () => {
    vi.useFakeTimers();
    const cache = createAdapter({ quitTimeoutMs: 50 });

    redisClient.quit.mockImplementation(() => new Promise(() => { /* intentionally never settles */ }));

    const p1 = cache.close();
    const p2 = cache.dispose();
    const p3 = cache.disconnect();

    await vi.advanceTimersByTimeAsync(60);
    await Promise.all([p1, p2, p3]);

    expect(redisClient.quit).toHaveBeenCalledTimes(1);
    expect(redisClient.disconnect).toHaveBeenCalledTimes(1);
  });

  it('declares url and password as secrets and syncs manifest version', () => {
    expect(manifest.version).toBe('2.123.0');
    expect(manifest.configSchema?.url).toMatchObject({ type: 'string', secret: true });
    expect(manifest.configSchema?.password).toMatchObject({ type: 'string', secret: true });
  });

  it('refuses unscoped clear when keyPrefix is empty', async () => {
    const cache = createAdapter({ keyPrefix: '' });
    await expect(cache.clear()).rejects.toMatchObject({
      code: 'KB_ADAPTER_OPERATION_FAILED',
      slot: 'cache',
      operation: 'clear',
    });
    await expect(cache.clear('*')).rejects.toMatchObject({
      code: 'KB_ADAPTER_OPERATION_FAILED',
      slot: 'cache',
      operation: 'clear',
    });
    expect(redisClient.scan).not.toHaveBeenCalled();

    redisClient.scan.mockResolvedValueOnce(['0', []]);
    await cache.clear('tenant:a:*');
    expect(redisClient.scan).toHaveBeenCalledWith('0', 'MATCH', 'tenant:a:*', 'COUNT', 100);
  });

  it('shares a single connect() promise across concurrent cold-start calls even while connecting', async () => {
    redisClient.status = 'wait';
    let finishConnect: () => void = () => {};
    redisClient.connect.mockImplementationOnce(async () => {
      redisClient.status = 'connecting';
      await new Promise<void>((resolve) => { finishConnect = resolve; });
      redisClient.status = 'ready';
    });

    const cache = createAdapter({});
    const p1 = cache.get('k1');
    const p2 = cache.get('k2');
    await Promise.resolve();
    finishConnect();
    await Promise.all([p1, p2]);

    expect(redisClient.connect).toHaveBeenCalledTimes(1);
    expect(redisClient.get).toHaveBeenCalledTimes(2);
  });
});
