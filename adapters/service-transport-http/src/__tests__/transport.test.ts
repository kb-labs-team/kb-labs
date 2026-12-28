import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { applyPortOffset, HttpServiceTransport, manifest } from '../index.js';
import type { HttpServiceTransportConfig } from '../index.js';

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP server address');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('HttpServiceTransport hardening', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('syncs manifest version to 2.123.0', () => {
    expect(manifest.version).toBe('2.123.0');
  });

  it('handles JSON responses, non-JSON 502 HTML/text bodies, and 3xx ok: false on call() and stream()', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: 42 }));
        return;
      }
      if (req.url === '/bad-gateway') {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html><body>Bad Gateway</body></html>');
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/json', 'content-type': 'text/plain' });
        res.end('Found');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    });
    cleanups.push(server.close);

    const transport = new HttpServiceTransport({
      services: { api: { url: server.url } },
    });
    cleanups.push(() => transport.dispose());

    const jsonRes = await transport.call('api', { path: '/json' });
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.payload).toEqual({ ok: true, value: 42 });

    const htmlRes = await transport.call('api', { path: '/bad-gateway' });
    expect(htmlRes.ok).toBe(false);
    expect(htmlRes.statusCode).toBe(502);
    expect(htmlRes.payload).toBe('<html><body>Bad Gateway</body></html>');

    const redirectRes = await transport.call('api', { path: '/redirect' });
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.statusCode).toBe(302);
    expect(redirectRes.payload).toBe('Found');

    const streamRedirect = await transport.stream('api', { path: '/redirect' });
    expect(streamRedirect.ok).toBe(false);
    expect(streamRedirect.statusCode).toBe(302);
    for await (const _chunk of streamRedirect.body) {
      // drain
    }
  });

  it('strips http-method and prevents overriding host or json content-type', async () => {
    let seenMethod: string | undefined;
    let seenHeaders: IncomingMessage['headers'] = {};
    let seenBody = '';

    const server = await startServer((req, res) => {
      seenMethod = req.method;
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      });
    });
    cleanups.push(server.close);

    const transport = new HttpServiceTransport({
      services: { api: { url: server.url } },
    });
    cleanups.push(() => transport.dispose());

    const res = await transport.call('api', {
      path: '/echo',
      payload: { hello: 'world' },
      metadata: {
        'http-method': 'PUT',
        host: 'evil.example.com',
        'content-type': 'text/plain',
        'x-custom': 'kept',
      },
    });

    expect(res.ok).toBe(true);
    expect(seenMethod).toBe('PUT');
    expect(seenHeaders['http-method']).toBeUndefined();
    expect(seenHeaders.host).not.toBe('evil.example.com');
    expect(seenHeaders['content-type']).toBe('application/json');
    expect(seenHeaders['x-custom']).toBe('kept');
    expect(JSON.parse(seenBody)).toEqual({ hello: 'world' });
  });

  it('enforces maxResponseBytes cap on call()', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('a'.repeat(1024));
    });
    cleanups.push(server.close);

    const transport = new HttpServiceTransport({
      services: { api: { url: server.url } },
      maxResponseBytes: 128,
    });
    cleanups.push(() => transport.dispose());

    await expect(transport.call('api', { path: '/big' })).rejects.toThrow(
      /exceeded maximum allowed size/,
    );
  });

  it('preserves timeoutMs and socketPath in publishListenAddress without mutating caller config', async () => {
    const originalConfig: HttpServiceTransportConfig = {
      services: {
        api: {
          url: 'http://127.0.0.1:0',
          socketPath: '/tmp/test-service.sock',
          timeoutMs: 1234,
        },
      },
    };
    const transport = new HttpServiceTransport(originalConfig);
    cleanups.push(() => transport.dispose());

    await transport.publishListenAddress('api', { host: '127.0.0.1', port: 4321 });

    expect(originalConfig.services.api).toEqual({
      url: 'http://127.0.0.1:0',
      socketPath: '/tmp/test-service.sock',
      timeoutMs: 1234,
    });
    expect(transport.connectionInfo('api')).toEqual({
      baseUrl: 'http://127.0.0.1:4321',
      socketPath: '/tmp/test-service.sock',
    });
    expect(transport.listenAddress('api')).toEqual({
      socketPath: '/tmp/test-service.sock',
    });
  });

  it('validates shifted port bounds in applyPortOffset()', () => {
    expect(applyPortOffset('http://127.0.0.1:1000', 0)).toBe('http://127.0.0.1:1000');
    expect(() => applyPortOffset('http://127.0.0.1:65535', 1)).toThrow(RangeError);
    expect(() => applyPortOffset('http://127.0.0.1:100', -100)).toThrow(RangeError);
    expect(() => applyPortOffset('http://127.0.0.1:100', -150)).toThrow(RangeError);
    expect(applyPortOffset('http://127.0.0.1:1', 65534)).toBe('http://127.0.0.1:65535');
  });

  it('clears pools on dispose()', async () => {
    const transport = new HttpServiceTransport({
      services: { api: { url: 'http://127.0.0.1:5555' } },
    });
    await transport.dispose();
    await expect(transport.call('api', { path: '/health' })).rejects.toThrow(
      'Unknown service: api',
    );
  });

  it('uses a separate pool for streams and does not double-apply offset after publishListenAddress()', async () => {
    const server = await startServer((req, res) => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('chunk-1\n');
        // Keep open until client aborts or test finishes.
        req.on('close', () => { res.end(); });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(server.close);

    const parsed = new URL(server.url);
    const transport = new HttpServiceTransport({
      services: { api: { url: 'http://127.0.0.1:0' } },
      offset: 100,
    });
    cleanups.push(() => transport.dispose());

    await transport.publishListenAddress('api', {
      host: parsed.hostname,
      port: Number(parsed.port),
    });

    expect(transport.connectionInfo('api')).toEqual({
      baseUrl: server.url,
      socketPath: undefined,
    });
    expect(transport.listenAddress('api')).toEqual({
      port: Number(parsed.port),
    });

    const controllers = Array.from({ length: 12 }, () => new AbortController());
    const streams = await Promise.all(
      controllers.map((c) => transport.stream('api', { path: '/stream', signal: c.signal })),
    );
    expect(streams).toHaveLength(12);

    // Even with 12 open streams (> RPC pool size of 10), RPC calls succeed immediately.
    const rpc = await transport.call('api', { path: '/ping' });
    expect(rpc.ok).toBe(true);

    for (const c of controllers) {
      c.abort();
    }
  });
});
