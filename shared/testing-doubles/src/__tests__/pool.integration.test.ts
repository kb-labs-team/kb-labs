import { createServer, type Server } from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  TEST_SERVICES_SCHEMA,
  TestServicesClient,
  TestServicesError,
  startTestServicesPool,
  type InstanceInfo,
  type TestServicesPool,
} from '../index.js';

function startEchoServer(): Promise<{ server: Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url }));
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address for echo server'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

describe('kb-testservices pool integration', () => {
  let pool: TestServicesPool;
  let upstream: { server: Server; url: string };
  const acquired: InstanceInfo[] = [];

  beforeAll(async () => {
    upstream = await startEchoServer();
    pool = await startTestServicesPool();
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled(acquired.map((inst) => pool.client.release(inst.id)));
    await pool.stop();
    // Idempotent second stop must succeed cleanly.
    await pool.stop();
    await closeServer(upstream.server);
  });

  it('reports health without authentication', async () => {
    const health = await pool.client.health();
    expect(health.ok).toBe(true);
    expect(health.schema).toBe(TEST_SERVICES_SCHEMA);
    expect(health.instances).toBe(0);
  });

  it('rejects missing/invalid admin token with 401', async () => {
    const badClient = new TestServicesClient({
      controlUrl: pool.controlUrl,
      adminToken: 'definitely-wrong-token',
    });

    await expect(badClient.list()).rejects.toMatchObject({
      name: 'TestServicesError',
      status: 401,
    });
  });

  it('rejects invalid service kind with 400', async () => {
    const res = await fetch(`${pool.controlUrl}/v1/instances`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pool.adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'does-not-exist' }),
    });
    expect(res.status).toBe(400);
  });

  it('acquires all 6 service kinds with expected env variables', async () => {
    const llm = await pool.client.acquire({ kind: 'llm', name: 'pool-test-llm' });
    acquired.push(llm);
    expect(llm.env.OPENAI_BASE_URL).toBeTruthy();
    expect(llm.env.OPENAI_API_KEY).toBeTruthy();
    expect(llm.env.VIBEPROXY_URL).toBeTruthy();
    expect(llm.env.VIBEPROXY_API_KEY).toBeTruthy();

    const github = await pool.client.acquire({ kind: 'github', name: 'pool-test-github' });
    acquired.push(github);
    expect(github.env.GITHUB_API_URL).toBeTruthy();
    expect(github.env.GITHUB_TOKEN).toBeTruthy();
    expect(github.env.GITHUB_WEBHOOK_SECRET).toBeTruthy();

    const s3 = await pool.client.acquire({ kind: 's3', name: 'pool-test-s3' });
    acquired.push(s3);
    expect(s3.env.S3_ENDPOINT).toBeTruthy();
    expect(s3.env.AWS_ACCESS_KEY_ID).toBeTruthy();
    expect(s3.env.AWS_SECRET_ACCESS_KEY).toBeTruthy();
    expect(s3.env.AWS_REGION).toBeTruthy();
    expect(s3.env.S3_BUCKET).toBeTruthy();

    const telegram = await pool.client.acquire({ kind: 'telegram', name: 'pool-test-telegram' });
    acquired.push(telegram);
    expect(telegram.env.TELEGRAM_API_BASE_URL).toBeTruthy();
    expect(telegram.env.TELEGRAM_BOT_TOKEN).toBeTruthy();
    expect(telegram.env.TELEGRAM_CHAT_ID).toBeTruthy();

    const netproxy = await pool.client.acquire({
      kind: 'netproxy',
      name: 'pool-test-netproxy',
      config: { upstream: upstream.url },
    });
    acquired.push(netproxy);
    expect(netproxy.env.UPSTREAM_PROXY_URL).toBeTruthy();

    const proxiedRes = await fetch(`${netproxy.env.UPSTREAM_PROXY_URL}/hello`);
    expect(proxiedRes.status).toBe(200);
    const proxiedJson = (await proxiedRes.json()) as { ok?: boolean; path?: string };
    expect(proxiedJson.ok).toBe(true);
    expect(proxiedJson.path).toBe('/hello');

    const releases = await pool.client.acquire({
      kind: 'releases',
      name: 'pool-test-releases',
      config: {
        index: {
          schema: 'kb.release-index/v1',
          channels: { stable: '1.0.0' },
          releases: [],
        },
      },
    });
    acquired.push(releases);
    expect(releases.env.KB_UPDATES_INDEX_URL).toBe(`${releases.url}/release-index.json`);
    expect(releases.env.KB_RELEASES_URL).toBe(releases.url);

    const listed = await pool.client.list();
    expect(listed.length).toBe(6);
    const fetched = await pool.client.get(llm.id);
    expect(fetched.id).toBe(llm.id);
    expect(fetched.kind).toBe('llm');
  });

  it('injects a one-shot 429 fault, redacts secrets in events, and verifies traffic', async () => {
    const llm = acquired.find((i) => i.kind === 'llm');
    expect(llm).toBeDefined();
    if (!llm) {
      return;
    }

    await pool.client.clearEvents(llm.id);
    await pool.client.setFaults(llm.id, [
      {
        name: 'once-429',
        method: 'POST',
        pathPrefix: '/v1/chat/completions',
        status: 429,
        retryAfterMs: 2000,
        once: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: { message: 'rate limited' } }),
      },
    ]);

    const configured = await pool.client.getFaults(llm.id);
    expect(configured).toHaveLength(1);

    const requestInit: RequestInit = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${llm.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    };

    const first = await fetch(`${llm.url}/v1/chat/completions`, requestInit);
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('2');

    const second = await fetch(`${llm.url}/v1/chat/completions`, requestInit);
    expect(second.status).toBe(200);

    const events = await pool.client.events(llm.id, {
      method: 'POST',
      pathPrefix: '/v1/chat/completions',
    });
    expect(events).toHaveLength(2);
    expect(events[0]?.status).toBe(429);
    expect(events[0]?.faultApplied).toBe('once-429');
    expect(events[1]?.status).toBe(200);

    for (const ev of events) {
      const authHeader = ev.headers?.authorization ?? '';
      expect(authHeader).not.toContain(llm.env.OPENAI_API_KEY);
      expect(authHeader).toBe('[REDACTED]');
    }

    const okVerify = await pool.client.verify(llm.id, {
      minRequests: 2,
      maxRequests: 2,
      method: 'POST',
      pathPrefix: '/v1/chat/completions',
      forbidStatus5xx: true,
    });
    expect(okVerify.ok).toBe(true);
    expect(okVerify.matched).toBe(2);
    expect(okVerify.violations).toEqual([]);

    const failVerify = await pool.client.verify(llm.id, {
      minRequests: 5,
      pathPrefix: '/v1/chat/completions',
    });
    expect(failVerify.ok).toBe(false);
    expect(failVerify.violations.length).toBeGreaterThan(0);
  });

  it('swaps release-index.json live, injects 503 fault, and verifies traffic on releases', async () => {
    const releases = acquired.find((i) => i.kind === 'releases');
    expect(releases).toBeDefined();
    if (!releases) {
      return;
    }

    await pool.client.clearEvents(releases.id);
    const updated = await pool.client.setReleasesIndex(releases.id, {
      schema: 'kb.release-index/v1',
      channels: { stable: '2.1.0' },
      releases: [],
    });
    expect(updated.ok).toBe(true);

    const okRes = await fetch(releases.env.KB_UPDATES_INDEX_URL!);
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { channels?: { stable?: string } };
    expect(okJson.channels?.stable).toBe('2.1.0');

    await pool.client.setFaults(releases.id, [
      {
        name: 'once-503',
        method: 'GET',
        pathExact: '/release-index.json',
        status: 503,
        once: true,
      },
    ]);
    const outage = await fetch(releases.env.KB_UPDATES_INDEX_URL!);
    expect(outage.status).toBe(503);

    const recovered = await fetch(releases.env.KB_UPDATES_INDEX_URL!);
    expect(recovered.status).toBe(200);

    const ver = await pool.client.verify(releases.id, {
      minRequests: 3,
      maxRequests: 3,
      method: 'GET',
      pathPrefix: '/release-index.json',
    });
    expect(ver.ok).toBe(true);
    expect(ver.matched).toBe(3);
  });

  it('releases an instance cleanly and returns 404 afterwards', async () => {
    const temp = await pool.client.acquire({ kind: 'llm', name: 'ephemeral' });
    const deleted = await pool.client.release(temp.id);
    expect(deleted.deleted).toBe(true);
    expect(deleted.id).toBe(temp.id);

    await expect(pool.client.get(temp.id)).rejects.toBeInstanceOf(TestServicesError);
    await expect(pool.client.get(temp.id)).rejects.toMatchObject({ status: 404 });
  });
});
