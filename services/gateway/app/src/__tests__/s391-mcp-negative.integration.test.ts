import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ICache, ILogger, IServiceTransport } from '@kb-labs/core-platform';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import type { JwtConfig } from '@kb-labs/gateway-auth';
import { createServer } from '../server.js';

function makeCache(): ICache {
  const store = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return (store.get(key) as T) ?? null; },
    async set(key: string, value: unknown) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
    async clear() { store.clear(); },
  } as unknown as ICache;
}

const noopLogger: ILogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => noopLogger,
} as unknown as ILogger;

const stubTransport: IServiceTransport = {
  connectionInfo: () => undefined,
  call: async () => ({ ok: true, statusCode: 200, payload: null }),
  stream: async () => { throw new Error('not used'); },
} as unknown as IServiceTransport;

const jwtConfig: JwtConfig = { secret: 's391-mcp-test-secret-at-least-32-chars!' };

interface RawHttpResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function sendRawPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: {
          ...headers,
          'content-length': String(Buffer.byteLength(body, 'utf8')),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('S-391.5 — MCP Streamable HTTP negative protocol conformance through Gateway', () => {
  let upstream: Server;
  let app: FastifyInstance;
  let gatewayPort: number;
  let plainBadRequestMode = false;
  let unknownToolStatus = 200;

  beforeAll(async () => {
    upstream = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      req.on('end', () => {
        const accept = String(req.headers.accept ?? '');
        if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
          res.writeHead(406, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Not Acceptable: Client must accept both application/json and text/event-stream',
            },
            id: null,
          }));
          return;
        }

        const rawBody = Buffer.concat(chunks).toString('utf8');
        let message: { jsonrpc?: string; id?: number | string | null; method?: string; params?: { name?: string } };
        try {
          message = JSON.parse(rawBody) as typeof message;
        } catch {
          if (plainBadRequestMode) {
            res.writeHead(400, { 'content-type': 'text/plain' });
            res.end('invalid json body');
            return;
          }
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error: Invalid JSON' },
            id: null,
          }));
          return;
        }

        if (message.method === 'tools/call') {
          const toolName = String(message.params?.name ?? '');
          res.writeHead(unknownToolStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: message.id ?? null,
            error: {
              code: -32602,
              message: `Unknown tool: ${toolName}`,
            },
          }));
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id ?? null, result: {} }));
      });
    });

    await new Promise<void>((resolve) => {
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamPort = (upstream.address() as { port: number }).port;

    app = await createServer(
      GatewayConfigSchema.parse({
        port: 0,
        access: { mode: 'local' },
        upstreams: {},
        staticTokens: {},
      }),
      makeCache(),
      noopLogger,
      jwtConfig,
      undefined,
      stubTransport,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [{ serviceId: 'mcp', rewritePrefix: '/', healthCheck: '/health' }],
      {
        resolveProjectService: async () => ({
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          pathPrefix: '/mcp',
          headers: {},
          release: () => undefined,
        }),
      },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    gatewayPort = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve, reject) => {
      upstream.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  });

  // case: S-391.5
  it('returns 406 JSON-RPC -32000 when Accept header is missing or incomplete', async () => {
    for (const headers of [
      { 'content-type': 'application/json' },
      { 'content-type': 'application/json', accept: 'application/json' },
    ]) {
      const response = await sendRawPost(
        gatewayPort,
        '/api/v1/projects/prj_s391/mcp',
        headers,
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      );

      expect(response.statusCode, response.body).toBe(406);
      expect(response.statusCode).not.toBe(500);
      expect(String(response.headers['content-type'] ?? '')).toContain('application/json');
      const body = JSON.parse(response.body) as {
        jsonrpc?: string;
        error?: { code?: number; message?: string };
      };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.error?.code).toBe(-32000);
      expect(body.error?.message).toContain('application/json');
      expect(body.error?.message).toContain('text/event-stream');
      expect(response.body).not.toContain('KB_RUNTIME_UNEXPECTED');
    }
  });

  // case: S-391.5
  it('returns 400 with a structured error envelope for malformed JSON bodies', async () => {
    plainBadRequestMode = false;
    const jsonRpcResponse = await sendRawPost(
      gatewayPort,
      '/api/v1/projects/prj_s391/mcp',
      { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      '{"jsonrpc":"2.0",',
    );
    expect(jsonRpcResponse.statusCode, jsonRpcResponse.body).toBe(400);
    expect(jsonRpcResponse.statusCode).not.toBe(500);
    const jsonRpcBody = JSON.parse(jsonRpcResponse.body) as {
      jsonrpc?: string;
      error?: { code?: number; message?: string };
    };
    expect(jsonRpcBody.jsonrpc).toBe('2.0');
    expect(jsonRpcBody.error?.code).toBe(-32700);
    expect(jsonRpcResponse.body).not.toContain('KB_RUNTIME_UNEXPECTED');

    plainBadRequestMode = true;
    const normalizedResponse = await sendRawPost(
      gatewayPort,
      '/api/v1/projects/prj_s391/mcp',
      { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      '{"jsonrpc":"2.0",',
    );
    plainBadRequestMode = false;
    expect(normalizedResponse.statusCode, normalizedResponse.body).toBe(400);
    expect(normalizedResponse.statusCode).not.toBe(500);
    const normalizedBody = JSON.parse(normalizedResponse.body) as {
      ok?: boolean;
      error?: { code?: string };
    };
    expect(normalizedBody.ok).toBe(false);
    expect(normalizedBody.error?.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect(normalizedResponse.body).not.toContain('KB_RUNTIME_UNEXPECTED');
  });

  // case: S-391.5
  it('preserves structured JSON-RPC error envelopes for unknown tools without wrapping to 500', async () => {
    for (const status of [200, 400]) {
      unknownToolStatus = status;
      const response = await sendRawPost(
        gatewayPort,
        '/api/v1/projects/prj_s391/mcp',
        { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'missing__tool_xyz', arguments: {} },
        }),
      );

      expect(response.statusCode, response.body).toBe(status);
      expect(response.statusCode).not.toBe(500);
      const body = JSON.parse(response.body) as {
        jsonrpc?: string;
        id?: number;
        error?: { code?: number; message?: string };
      };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.id).toBe(42);
      expect(body.error?.code).toBe(-32602);
      expect(body.error?.message).toContain('missing__tool_xyz');
      expect(response.body).not.toContain('KB_RUNTIME_UNEXPECTED');
    }
  });
});
