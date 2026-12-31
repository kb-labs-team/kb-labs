import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { TestServicesClient, TestServicesError } from './client.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

const servers: Array<ReturnType<typeof createServer>> = [];

async function startStubServer(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP address');
  }
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) => new Promise<void>((resolve) => {
        s.close(() => {
          resolve();
        });
      }),
    ),
  );
});

describe('TestServicesClient', () => {
  it('omits auth on health(), sends Bearer token and query params on events()', async () => {
    const seen: Array<{ method?: string; url?: string; auth?: string }> = [];
    const controlUrl = await startStubServer((req, res) => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/health') {
        res.end(JSON.stringify({ ok: true, schema: 'kb.test-services/v1', instances: 0 }));
        return;
      }
      res.end(JSON.stringify({ events: [] }));
    });

    const client = new TestServicesClient({ controlUrl: `${controlUrl}/`, adminToken: 'secret-tok' });
    expect(client.controlUrl).toBe(controlUrl);

    const health = await client.health();
    expect(health.ok).toBe(true);

    const events = await client.events('inst/1', {
      sinceSeq: 3,
      method: 'POST',
      pathPrefix: '/v1/messages',
    });
    expect(events).toEqual([]);

    expect(seen[0]).toEqual({ method: 'GET', url: '/health', auth: undefined });
    expect(seen[1]).toEqual({
      method: 'GET',
      url: '/v1/instances/inst%2F1/events?sinceSeq=3&method=POST&pathPrefix=%2Fv1%2Fmessages',
      auth: 'Bearer secret-tok',
    });
  });

  it('throws TestServicesError with status, method, path, and parsed response body on failure', async () => {
    const controlUrl = await startStubServer((_req, res) => {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'instance not found' }));
    });

    const client = new TestServicesClient({ controlUrl, adminToken: 'secret-tok' });
    const err = await client.get('missing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestServicesError);
    expect(err).toMatchObject({
      status: 404,
      method: 'GET',
      path: '/v1/instances/missing',
      responseBody: { error: 'instance not found' },
    });
  });

  it('posts release index updates via setReleasesIndex()', async () => {
    const seen: Array<{ method?: string; url?: string; auth?: string; body?: string }> = [];
    const controlUrl = await startStubServer((req, res, body) => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });

    const client = new TestServicesClient({ controlUrl, adminToken: 'tok' });
    const res = await client.setReleasesIndex('rel-1', {
      schema: 'kb.release-index/v1',
      channels: { stable: '2.5.0' },
      releases: [],
    });
    expect(res).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/v1/instances/rel-1/releases/index',
      auth: 'Bearer tok',
    });
    expect(JSON.parse(seen[0]?.body ?? '{}')).toEqual({
      schema: 'kb.release-index/v1',
      channels: { stable: '2.5.0' },
      releases: [],
    });
  });
});
