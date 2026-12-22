import { describe, it, expect } from 'vitest';
import type { ILogger, IServiceTransport } from '@kb-labs/core-platform';
import { mockServiceTransport, noopLogger, NoOpLogger } from '../index.js';

describe('mockServiceTransport', () => {
  it('implements IServiceTransport with safe defaults and spies', async () => {
    const transport: IServiceTransport = mockServiceTransport();
    const mock = mockServiceTransport();

    expect(transport.connectionInfo('workflow')).toBeUndefined();
    expect(await transport.resolveProjectService('proj-1', 'mcp')).toBeUndefined();
    expect(transport.listenAddress?.('workflow')).toBeUndefined();
    expect(await transport.call('workflow', { path: '/health' })).toEqual({
      ok: true,
      statusCode: 200,
    });
    const streamRes = await transport.stream('workflow', { path: '/events' });
    expect(streamRes.ok).toBe(true);
    expect(streamRes.statusCode).toBe(200);
    const chunks: Uint8Array[] = [];
    for await (const chunk of streamRes.body) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([]);
    expect(await transport.health?.()).toEqual({ status: 'ok', services: {} });

    await mock.call('rest', { path: '/api/v1/status' });
    expect(mock.call).toHaveBeenCalledWith('rest', { path: '/api/v1/status' });
  });

  it('supports overrides for call, stream, connectionInfo, resolveProjectService, listenAddress, and health', async () => {
    const payload = { ok: true };
    const transport = mockServiceTransport({
      connectionInfo: (id) => (id === 'rest' ? { baseUrl: 'http://127.0.0.1:5050' } : undefined),
      resolveProjectService: async (projectId, serviceId) => ({
        baseUrl: `http://127.0.0.1:9000/${projectId}/${serviceId}`,
      }),
      listenAddress: () => ({ port: 5050 }),
      call: async () => ({ ok: true, statusCode: 201, payload }),
      stream: async () => ({
        ok: true,
        statusCode: 200,
        body: (async function* () {
          yield new TextEncoder().encode('chunk');
        })(),
      }),
      health: async () => ({ status: 'degraded', services: { rest: false } }),
    });

    expect(transport.connectionInfo('rest')).toEqual({ baseUrl: 'http://127.0.0.1:5050' });
    expect(transport.connectionInfo('unknown')).toBeUndefined();
    expect(await transport.resolveProjectService('p1', 'mcp')).toEqual({
      baseUrl: 'http://127.0.0.1:9000/p1/mcp',
    });
    expect(transport.listenAddress('rest')).toEqual({ port: 5050 });
    expect(await transport.call('rest', { path: '/items' })).toEqual({
      ok: true,
      statusCode: 201,
      payload,
    });
    const streamRes = await transport.stream('rest', { path: '/sse' });
    const chunks: string[] = [];
    for await (const chunk of streamRes.body) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    expect(chunks).toEqual(['chunk']);
    expect(await transport.health()).toEqual({ status: 'degraded', services: { rest: false } });
  });

  it('resets spy history on reset()', async () => {
    const transport = mockServiceTransport();
    transport.connectionInfo('rest');
    await transport.call('rest', { path: '/health' });
    await transport.stream('rest', { path: '/events' });
    await transport.resolveProjectService('p1', 'mcp');
    transport.listenAddress('rest');
    await transport.health();

    transport.reset();

    expect(transport.connectionInfo).not.toHaveBeenCalled();
    expect(transport.call).not.toHaveBeenCalled();
    expect(transport.stream).not.toHaveBeenCalled();
    expect(transport.resolveProjectService).not.toHaveBeenCalled();
    expect(transport.listenAddress).not.toHaveBeenCalled();
    expect(transport.health).not.toHaveBeenCalled();
  });
});

describe('noopLogger', () => {
  it('returns a NoOpLogger implementing ILogger', async () => {
    const logger: ILogger = noopLogger();
    expect(logger).toBeInstanceOf(NoOpLogger);
    logger.trace('t');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e', new Error('boom'));
    logger.fatal('f', new Error('fatal'));
    await expect(logger.flush()).resolves.toBeUndefined();
    expect(logger.child({ module: 'test' })).toBe(logger);
  });
});
