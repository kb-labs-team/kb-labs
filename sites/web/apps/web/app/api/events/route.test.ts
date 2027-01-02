import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/site-config', () => ({
  API_URL: 'https://api.kblabs.dev',
}));

import { OPTIONS, POST } from './route';

describe('S-380.7 — POST /api/events streaming body limit and Origin enforcement', () => {
  const originalAllowedOrigins = process.env.EVENTS_ALLOWED_ORIGINS;

  afterEach(() => {
    if (originalAllowedOrigins === undefined) {
      delete process.env.EVENTS_ALLOWED_ORIGINS;
    } else {
      process.env.EVENTS_ALLOWED_ORIGINS = originalAllowedOrigins;
    }
  });

  // case: S-380.7
  it('cancels streaming bodies exceeding 16 KiB and returns 413 without reading trailing chunks', async () => {
    const encoder = new TextEncoder();
    const chunk = encoder.encode('x'.repeat(8_192));
    let pullCount = 0;
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(chunk);
        if (pullCount >= 20) {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://kblabs.ru',
      },
      body: stream,
      // @ts-expect-error Node.js Request requires duplex when sending a ReadableStream body
      duplex: 'half',
    });

    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pullCount).toBeLessThan(20);
  });

  // case: S-380.7
  it('cancels req.body on content-length fast 413 rejection', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });

    const req = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '999999',
        origin: 'https://kblabs.ru',
      },
      body: stream,
      // @ts-expect-error Node.js Request requires duplex when sending a ReadableStream body
      duplex: 'half',
    });

    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
  });

  // case: S-380.7
  it('rejects cross-origin Origin headers and spoofed X-Forwarded-Host with 403', async () => {
    const req = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ events: [{ type: 'page_view', tags: { path: '/' } }] }),
    });
    expect((await POST(req)).status).toBe(403);

    const spoofedXfh = new Request('http://127.0.0.1:3000/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: 'kblabs.ru',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'https',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    expect((await POST(spoofedXfh)).status).toBe(403);
  });

  // case: S-380.7
  it('allows explicit EVENTS_ALLOWED_ORIGINS for POST and OPTIONS preflight', async () => {
    process.env.EVENTS_ALLOWED_ORIGINS = 'https://demo.kblabs.ru';

    const preflight = new Request('https://kblabs.ru/api/events', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://demo.kblabs.ru',
        'access-control-request-method': 'POST',
      },
    });
    const preflightRes = await OPTIONS(preflight);
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://demo.kblabs.ru');
    expect(preflightRes.headers.get('vary')).toBe('Origin');

    const crossPost = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://demo.kblabs.ru',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    const crossRes = await POST(crossPost);
    expect(crossRes.status).toBe(204);
    expect(crossRes.headers.get('access-control-allow-origin')).toBe('https://demo.kblabs.ru');
    expect(crossRes.headers.get('vary')).toBe('Origin');

    // Non-allowlisted origins are still rejected
    const evilPreflight = new Request('https://kblabs.ru/api/events', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    });
    expect((await OPTIONS(evilPreflight)).status).toBe(403);
  });

  // case: S-380.7
  it('preserves same-origin and Origin-less requests', async () => {
    const sameOriginReq = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://kblabs.ru',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    expect((await POST(sameOriginReq)).status).toBe(204);

    const noOriginReq = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    expect((await POST(noOriginReq)).status).toBe(204);

    // Reverse proxy: req.url is internal localhost while Host/X-Forwarded-Proto match Origin
    const proxiedReq = new Request('http://127.0.0.1:3000/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: 'kblabs.ru',
        'x-forwarded-proto': 'https',
        origin: 'https://kblabs.ru',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    expect((await POST(proxiedReq)).status).toBe(204);

    // Opaque "null" Origin must be rejected
    const nullOriginReq = new Request('https://kblabs.ru/api/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'null',
      },
      body: JSON.stringify({ events: [{ type: 'invalid-type!' }] }),
    });
    expect((await POST(nullOriginReq)).status).toBe(403);
  });
});
