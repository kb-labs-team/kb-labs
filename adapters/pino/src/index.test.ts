import { describe, expect, it, vi } from 'vitest';
import { LogRingBuffer, manifest, PinoLoggerAdapter } from './index.js';
import type { LogLevel } from '@kb-labs/sdk/adapters';

describe('PinoLoggerAdapter', () => {
  // case: S-378.8
  it.each([
    ['info', ['info', 'warn']],
    ['debug', ['debug', 'info', 'warn']],
    ['silent', []],
  ] as const)('uses the effective %s threshold for history and live delivery', async (level, expected) => {
    vi.stubEnv('KB_LOG_LEVEL', level);
    try {
      const logger = new PinoLoggerAdapter({ level: 'trace', streaming: { enabled: true } });
      const delivered: LogLevel[] = [];
      logger.onLog(record => { delivered.push(record.level); });
      const child = logger.child({ serviceId: 'state-daemon' });
      child.debug('poll');
      logger.info('business');
      child.warn('degraded');
      await logger.flush();
      expect(delivered).toEqual(expected);
      expect(logger.getLogBuffer()?.query().map(record => record.level).sort()).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('includes child bindings in onLog records', () => {
    const logger = new PinoLoggerAdapter({ level: 'debug' });
    const callback = vi.fn();
    logger.onLog(callback);

    const child = logger.child({
      traceId: 'trace-1',
      requestId: 'req-1',
      invocationId: 'inv-1',
    });

    child.info('hello', { step: 'start' });

    expect(callback).toHaveBeenCalledTimes(1);
    const [record] = callback.mock.calls[0]!;
    expect(record.fields).toMatchObject({
      traceId: 'trace-1',
      requestId: 'req-1',
      invocationId: 'inv-1',
      step: 'start',
    });
  });

  it('propagates nested child bindings in onLog records', () => {
    const logger = new PinoLoggerAdapter({ level: 'debug' });
    const callback = vi.fn();
    logger.onLog(callback);

    const child = logger.child({ traceId: 'trace-1' }).child({ spanId: 'span-2' });
    child.debug('nested');

    expect(callback).toHaveBeenCalledTimes(1);
    const [record] = callback.mock.calls[0]!;
    expect(record.fields).toMatchObject({
      traceId: 'trace-1',
      spanId: 'span-2',
    });
  });

  it('waits for asynchronous logger extensions before resolving flush', async () => {
    const logger = new PinoLoggerAdapter({ level: 'info' });
    let beginDelivery: () => void = () => {};
    let finishDelivery: () => void = () => {};
    const started = new Promise<void>((resolve) => { beginDelivery = resolve; });
    const blocked = new Promise<void>((resolve) => { finishDelivery = resolve; });
    let completed = false;
    logger.onLog(async () => {
      beginDelivery();
      await blocked;
      completed = true;
    });

    logger.info('pending extension delivery');
    await started;
    let flushCompleted = false;
    const flushing = logger.flush().then(() => { flushCompleted = true; });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(completed).toBe(false);
    expect(flushCompleted).toBe(false);

    finishDelivery();
    await flushing;
    expect(completed).toBe(true);
  });

  it('syncs manifest version to 2.123.0', () => {
    expect(manifest.version).toBe('2.123.0');
  });

  it('bounds flush() with a timeout when an onLog sink stalls', async () => {
    const logger = new PinoLoggerAdapter({ level: 'info', flushTimeoutMs: 50 });
    logger.onLog(() => new Promise<void>(() => { /* never resolves */ }));

    logger.info('stalled');
    const started = Date.now();
    await logger.flush();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('caps pendingDeliveries when an onLog sink never resolves', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const logger = new PinoLoggerAdapter({
        level: 'info',
        maxPendingDeliveries: 2,
        flushTimeoutMs: 20,
      });
      let calls = 0;
      logger.onLog(() => {
        calls += 1;
        return new Promise<void>(() => { /* never resolves */ });
      });

      logger.info('one');
      logger.info('two');
      logger.info('three');
      expect(calls).toBe(2);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('exceeded cap (2)'));
      await logger.flush();
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('handles maxSize <= 0 and unknown query.level as fail-closed in LogRingBuffer', () => {
    const zeroBuffer = new LogRingBuffer(0, 60_000);
    zeroBuffer.append({
      id: 'z1',
      timestamp: Date.now(),
      level: 'info',
      message: 'dropped',
      fields: {},
      source: 'test',
    });
    expect(zeroBuffer.query()).toEqual([]);

    const buffer = new LogRingBuffer(10, 60_000);
    buffer.append({
      id: 'e1',
      timestamp: Date.now(),
      level: 'error',
      message: 'boom',
      fields: {},
      source: 'test',
    });
    expect(buffer.query({ level: 'not-a-level' as LogLevel })).toEqual([]);
  });

  it('redacts sensitive fields in onLog extension records including nested objects', () => {
    const logger = new PinoLoggerAdapter({ level: 'info' });
    const received: Array<Record<string, unknown>> = [];
    logger.onLog((record) => {
      received.push(record.fields);
    });

    logger.info('auth attempt', {
      apiKey: 'sk-secret',
      token: 'tok-secret',
      nested: { password: 'pw', safe: 'ok' },
      authorization: 'Bearer abc',
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      apiKey: '[REDACTED]',
      token: '[REDACTED]',
      nested: { password: '[REDACTED]', safe: 'ok' },
      authorization: '[REDACTED]',
    });
  });
});

