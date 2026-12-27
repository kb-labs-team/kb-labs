import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createConnection } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConsoleLogger } from '@kb-labs/core-platform/inmemory';
import { StateDaemonServer } from '../server.js';

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function sendRawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('StateDaemonServer security guards (S-381.1)', () => {
  let server: StateDaemonServer;
  let port = 0;
  const secret = 's381-test-state-secret';

  beforeAll(async () => {
    server = new StateDaemonServer({
      port: 0,
      host: '127.0.0.1',
      secret,
      allowedHosts: ['custom-state.internal'],
      logger: new ConsoleLogger(),
      publishListenAddress: async (address) => {
        port = address.port;
      },
    });
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('omits wildcard CORS headers on responses', async () => {
    const res = await sendRawRequest(port, {
      path: '/health',
      headers: { host: `localhost:${port}` },
    });

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
    expect(res.headers['access-control-allow-headers']).toBeUndefined();
  });

  it('rejects browser cross-origin requests with 403 KB_AUTH_FORBIDDEN', async () => {
    const res = await sendRawRequest(port, {
      path: '/health',
      headers: {
        host: `localhost:${port}`,
        origin: 'https://evil.example',
      },
    });

    expect(res.status).toBe(403);
    const json = JSON.parse(res.body) as { ok: boolean; error: { code: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('KB_AUTH_FORBIDDEN');
  });

  it('rejects DNS-rebinding Host headers with 403 KB_AUTH_FORBIDDEN', async () => {
    const res = await sendRawRequest(port, {
      path: '/health',
      headers: { host: `evil.example:${port}` },
    });

    expect(res.status).toBe(403);
    const json = JSON.parse(res.body) as { ok: boolean; error: { code: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('KB_AUTH_FORBIDDEN');
  });

  it.each([
    'localhost',
    'localhost:7777',
    '127.0.0.1:7777',
    '[::1]:7777',
    'state:7777',
    'kb-state-daemon:7777',
    'STATE-DAEMON:7777',
    'custom-state.internal:7777',
  ])('allows trusted Host header %s', async (hostHeader) => {
    const res = await sendRawRequest(port, {
      path: '/health',
      headers: { host: hostHeader },
    });

    expect(res.status).toBe(200);
  });

  it('keeps probe endpoints accessible without secret and protects /stats', async () => {
    for (const path of ['/health', '/ready', '/metrics', '/observability/describe', '/observability/health']) {
      const res = await sendRawRequest(port, {
        path,
        headers: { host: `localhost:${port}` },
      });
      expect(res.status).toBe(200);
      if (path === '/health') {
        const body = JSON.parse(res.body) as Record<string, unknown>;
        expect(body.namespaces).toBeUndefined();
        expect(body.byTenant).toBeUndefined();
      }
    }

    const unauthStats = await sendRawRequest(port, {
      path: '/stats',
      headers: { host: `localhost:${port}` },
    });
    expect(unauthStats.status).toBe(401);

    const authStats = await sendRawRequest(port, {
      path: '/stats',
      headers: {
        host: `localhost:${port}`,
        'x-state-secret': secret,
      },
    });
    expect(authStats.status).toBe(200);
  });

  it('returns 401 KB_AUTH_REQUIRED for /state/* without valid secret', async () => {
    const missing = await sendRawRequest(port, {
      path: '/state/missing-key',
      headers: { host: `localhost:${port}` },
    });
    expect(missing.status).toBe(401);
    const missingJson = JSON.parse(missing.body) as { ok: boolean; error: { code: string } };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.error.code).toBe('KB_AUTH_REQUIRED');

    const wrong = await sendRawRequest(port, {
      path: '/state/missing-key',
      headers: {
        host: `localhost:${port}`,
        'x-state-secret': 'wrong-secret',
      },
    });
    expect(wrong.status).toBe(401);
  });

  it('allows /state/* with matching x-state-secret or x-internal-secret', async () => {
    const putRes = await sendRawRequest(port, {
      method: 'PUT',
      path: '/state/s381-key',
      headers: {
        host: `localhost:${port}`,
        'content-type': 'application/json',
        'x-state-secret': secret,
      },
      body: JSON.stringify({ value: { ok: true } }),
    });
    expect(putRes.status).toBe(204);

    const getRes = await sendRawRequest(port, {
      path: '/state/s381-key',
      headers: {
        host: `localhost:${port}`,
        'x-internal-secret': secret,
      },
    });
    expect(getRes.status).toBe(200);
    expect(JSON.parse(getRes.body)).toEqual({ ok: true });

    const missingRes = await sendRawRequest(port, {
      path: '/state/s381-absent',
      headers: {
        host: `localhost:${port}`,
        'x-state-secret': secret,
      },
    });
    expect(missingRes.status).toBe(404);
  });

  it('rejects missing or empty Host header with 403 KB_AUTH_FORBIDDEN', async () => {
    const sendRawTcp = (raw: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port });
        let data = '';
        socket.on('connect', () => socket.write(raw));
        socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
        socket.on('end', () => {
          const [head = '', ...rest] = data.split('\r\n\r\n');
          const statusLine = head.split('\r\n', 1)[0] ?? '';
          const status = Number.parseInt(statusLine.split(' ')[1] ?? '0', 10);
          resolve({ status, body: rest.join('\r\n\r\n') });
        });
        socket.on('error', reject);
      });

    const emptyHost = await sendRawTcp('GET /health HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n');
    expect(emptyHost.status).toBe(403);
    expect((JSON.parse(emptyHost.body) as { error: { code: string } }).error.code).toBe('KB_AUTH_FORBIDDEN');

    const missingHost = await sendRawTcp('GET /health HTTP/1.0\r\nConnection: close\r\n\r\n');
    expect(missingHost.status).toBe(403);
    expect((JSON.parse(missingHost.body) as { error: { code: string } }).error.code).toBe('KB_AUTH_FORBIDDEN');
  });

  it('fails closed with 503 KB_AUTH_REQUIRED when secret is unset in secured mode', async () => {
    const prevSecured = process.env.KB_SECURED_MODE;
    const prevStateSecret = process.env.KB_STATE_DAEMON_SECRET;
    process.env.KB_SECURED_MODE = 'true';
    delete process.env.KB_STATE_DAEMON_SECRET;

    let securedPort = 0;
    const unconfiguredServer = new StateDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new ConsoleLogger(),
      publishListenAddress: async (address) => { securedPort = address.port; },
    });
    await unconfiguredServer.start();
    try {
      const res = await sendRawRequest(securedPort, {
        path: '/state/any-key',
        headers: { host: `localhost:${securedPort}` },
      });
      expect(res.status).toBe(503);
      expect((JSON.parse(res.body) as { error: { code: string } }).error.code).toBe('KB_AUTH_REQUIRED');
    } finally {
      await unconfiguredServer.stop();
      if (prevSecured === undefined) { delete process.env.KB_SECURED_MODE; }
      else { process.env.KB_SECURED_MODE = prevSecured; }
      if (prevStateSecret === undefined) { delete process.env.KB_STATE_DAEMON_SECRET; }
      else { process.env.KB_STATE_DAEMON_SECRET = prevStateSecret; }
    }
  });

  it('fails closed with 503 KB_AUTH_REQUIRED and redacts /health when KB_TOPOLOGY=secured and secret is unset', async () => {
    const prevSecured = process.env.KB_SECURED_MODE;
    const prevTopology = process.env.KB_TOPOLOGY;
    const prevGatewaySecret = process.env.GATEWAY_INTERNAL_SECRET;
    const prevStateSecret = process.env.KB_STATE_DAEMON_SECRET;
    delete process.env.KB_SECURED_MODE;
    delete process.env.GATEWAY_INTERNAL_SECRET;
    delete process.env.KB_STATE_DAEMON_SECRET;
    process.env.KB_TOPOLOGY = 'secured';

    let securedPort = 0;
    const unconfiguredServer = new StateDaemonServer({
      port: 0,
      host: '127.0.0.1',
      logger: new ConsoleLogger(),
      publishListenAddress: async (address) => { securedPort = address.port; },
    });
    await unconfiguredServer.start();
    try {
      for (const path of ['/state/any-key', '/stats']) {
        const res = await sendRawRequest(securedPort, {
          path,
          headers: { host: `localhost:${securedPort}` },
        });
        expect(res.status, path).toBe(503);
        expect((JSON.parse(res.body) as { error: { code: string } }).error.code).toBe('KB_AUTH_REQUIRED');
      }

      const healthRes = await sendRawRequest(securedPort, {
        path: '/health',
        headers: { host: `localhost:${securedPort}` },
      });
      expect(healthRes.status).toBe(200);
      const healthBody = JSON.parse(healthRes.body) as Record<string, unknown>;
      expect(healthBody.namespaces).toBeUndefined();
      expect(healthBody.byTenant).toBeUndefined();
    } finally {
      await unconfiguredServer.stop();
      if (prevSecured === undefined) { delete process.env.KB_SECURED_MODE; }
      else { process.env.KB_SECURED_MODE = prevSecured; }
      if (prevTopology === undefined) { delete process.env.KB_TOPOLOGY; }
      else { process.env.KB_TOPOLOGY = prevTopology; }
      if (prevGatewaySecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
      else { process.env.GATEWAY_INTERNAL_SECRET = prevGatewaySecret; }
      if (prevStateSecret === undefined) { delete process.env.KB_STATE_DAEMON_SECRET; }
      else { process.env.KB_STATE_DAEMON_SECRET = prevStateSecret; }
    }
  });
});
