import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecutionRequest } from '@kb-labs/core-platform';
import {
  GatewayDispatchTransport,
  GatewayHostResolver,
} from '../transport/dispatch-transport.js';

interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const servers: Array<ReturnType<typeof createServer>> = [];

async function startServer(
  handler: (req: RecordedRequest, res: ServerResponse, attempt: number) => void,
): Promise<{ url: string; recorded: RecordedRequest[] }> {
  const recorded: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry: RecordedRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      recorded.push(entry);
      handler(entry, res, recorded.length);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, recorded };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }
});

const sampleRequest: ExecutionRequest = {
  executionId: 'exec-1',
  descriptor: { pluginId: 'demo' },
  pluginRoot: '/plugins/demo',
  handlerRef: 'index.js#run',
  input: { ok: true },
  timeoutMs: 5_000,
};

describe('GatewayDispatchTransport', () => {
  it('posts execution payload with x-internal-secret and returns parsed result', async () => {
    const { url, recorded } = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { status: 'done' } }));
    });

    const transport = new GatewayDispatchTransport({
      dispatchEndpoint: `${url}/internal/dispatch`,
      internalSecret: 'test-secret',
      runtimeHostId: 'host-1',
      namespaceId: 'ns-alpha',
    });

    const result = await transport.execute(sampleRequest);
    expect(result).toEqual({ data: { status: 'done' } });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.method).toBe('POST');
    expect(recorded[0]?.url).toBe('/internal/dispatch');
    expect(recorded[0]?.headers['x-internal-secret']).toBe('test-secret');
    expect(recorded[0]?.body).toEqual({
      hostId: 'host-1',
      namespaceId: 'ns-alpha',
      adapter: 'execution',
      method: 'execute',
      args: [sampleRequest],
    });
  });

  it('retries on HTTP 503 when retryOn503 is configured and succeeds', async () => {
    const { url, recorded } = await startServer((_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('host warming up');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: 'recovered' }));
    });

    const transport = new GatewayDispatchTransport({
      dispatchEndpoint: `${url}/internal/dispatch`,
      internalSecret: 'test-secret',
      runtimeHostId: 'host-1',
      retryOn503: { maxAttempts: 2, delayMs: 10 },
    });

    const result = await transport.execute(sampleRequest);
    expect(result).toEqual({ data: 'recovered' });
    expect(recorded).toHaveLength(2);
  });

  it('throws on non-retryable HTTP 500 error responses', async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
    });

    const transport = new GatewayDispatchTransport({
      dispatchEndpoint: `${url}/internal/dispatch`,
      internalSecret: 'test-secret',
      runtimeHostId: 'host-1',
    });

    await expect(transport.execute(sampleRequest)).rejects.toThrow('HTTP 500 — boom');
  });
});

describe('GatewayHostResolver', () => {
  it('requires internalSecret', () => {
    expect(
      () => new GatewayHostResolver({ gatewayUrl: 'http://127.0.0.1:4000', internalSecret: '' }),
    ).toThrow('internalSecret is required');
  });

  it('resolves hostId and namespaceId on HTTP 200 and returns null on HTTP 404', async () => {
    const { url, recorded } = await startServer((req, res) => {
      const target = req.body.target as { namespace?: string };
      if (target.namespace === 'missing') {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hostId: 'host-42', namespaceId: 'ns-prod', strategy: 'pinned' }));
    });

    const resolver = new GatewayHostResolver({
      gatewayUrl: url,
      internalSecret: 'resolver-secret',
    });

    const found = await resolver.resolve({ namespace: 'ns-prod' });
    expect(found).toEqual({ hostId: 'host-42', strategy: 'pinned', namespaceId: 'ns-prod' });
    expect(recorded[0]?.url).toBe('/internal/resolve-host');
    expect(recorded[0]?.headers['x-internal-secret']).toBe('resolver-secret');

    const missing = await resolver.resolve({ namespace: 'missing' });
    expect(missing).toBeNull();
  });
});
