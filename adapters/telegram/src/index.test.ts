import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTelegramChannel } from './index.js';
import { manifest } from './manifest.js';
import type { NotificationEvent } from '@kb-labs/sdk/adapters';

const VALID_TOKEN = '123456:ABC-DEF_test';

const BASE_EVENT: NotificationEvent = {
  id: 'test-id',
  title: 'Test Title',
  body: 'Test body',
  severity: 'info',
  emittedAt: Date.now(),
};

function makeChannel() {
  return createTelegramChannel({ botToken: VALID_TOKEN, chatId: '-1001234567890' }, 'tg');
}

describe('TelegramChannel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is available when botToken and chatId are set', () => {
    expect(makeChannel().isAvailable()).toBe(true);
  });

  it('is unavailable when botToken is empty', () => {
    const ch = createTelegramChannel({ botToken: '', chatId: '-1001' }, 'tg');
    expect(ch.isAvailable()).toBe(false);
  });

  it('exposes rateLimit = 30', () => {
    expect(makeChannel().rateLimit).toBe(30);
  });

  it('sends correct request body', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();
    await ch.send(BASE_EVENT);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${VALID_TOKEN}/sendMessage`);
    const body = JSON.parse(init.body as string);
    expect(body.chat_id).toBe('-1001234567890');
    expect(body.parse_mode).toBe('HTML');
    expect(body.text).toContain('<b>Test Title</b>');
    expect(body.text).toContain('Test body');
  });

  it('HTML-escapes title and body (R5)', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();
    await ch.send({ ...BASE_EVENT, title: '<script>', body: 'a & b > c' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('&lt;script&gt;');
    expect(body.text).toContain('a &amp; b &gt; c');
  });

  it('truncates body at 3800 chars and appends marker (R4)', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();
    await ch.send({ ...BASE_EVENT, body: 'x'.repeat(4000) });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('…(truncated)');
    expect(body.text.length).toBeLessThan(4096);
  });

  it('includes action link when provided', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();
    await ch.send({ ...BASE_EVENT, action: { url: 'https://example.com', label: 'Open' } });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.text).toContain('<a href="https://example.com">Open</a>');
  });

  it('throws retryable error on 429', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, text: async () => 'Too Many Requests' });
    const ch = makeChannel();
    await expect(ch.send(BASE_EVENT)).rejects.toThrow('429');
    const err = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error & { retryable?: boolean };
    expect(err.retryable).not.toBe(false);
  });

  it('throws retryable error on 500', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'Server Error' });
    const ch = makeChannel();
    const err = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error & { retryable?: boolean };
    expect(err).toBeInstanceOf(Error);
    expect(err.retryable).not.toBe(false);
  });

  it('marks 400 as non-retryable', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, text: async () => 'Bad Request' });
    const ch = makeChannel();
    const err = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error & { retryable?: boolean };
    expect(err).toBeInstanceOf(Error);
    expect(err.retryable).toBe(false);
  });

  it('throws on network/timeout error (retryable)', async () => {
    fetchMock.mockRejectedValue(new Error(`fetch failed for https://api.telegram.org/bot${VALID_TOKEN}/sendMessage`));
    const ch = makeChannel();
    const err = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('fetch failed');
    expect(err.message).not.toContain(VALID_TOKEN);
    expect(err.message).toContain('[REDACTED]');
  });

  it('escapes action.url attributes and drops disallowed schemes', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();

    await ch.send({
      ...BASE_EVENT,
      action: { url: 'https://example.com/path?a=1&b="2"', label: 'Open' },
    });
    const body1 = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body1.text).toContain('<a href="https://example.com/path?a=1&amp;b=&quot;2&quot;">Open</a>');

    await ch.send({
      ...BASE_EVENT,
      action: { url: 'javascript:alert(1)', label: 'Click' },
    });
    const body2 = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(body2.text).not.toContain('<a ');
    expect(body2.text).not.toContain('javascript:');
    expect(body2.text).toContain('Click');
  });

  it('enforces 4096 display-text limit safely with surrogate pairs and HTML entities', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    const ch = makeChannel();

    await ch.send({
      ...BASE_EVENT,
      title: 'T'.repeat(500),
      body: '😀'.repeat(2000) + '&<>',
      action: { url: 'https://example.com', label: 'A'.repeat(200) },
    });
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    // Strip HTML tags and decode entities to inspect display text length.
    const displayText = String(body.text)
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    expect(Array.from(displayText).length).toBeLessThanOrEqual(4096);
    // Ensure no lone UTF-16 surrogates remain.
    expect(displayText).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('parses retry_after into retryAfterMs on 429 and detects HTTP 200 ok=false', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({
        ok: false,
        description: 'Too Many Requests: retry after 7',
        parameters: { retry_after: 7 },
      }),
    });
    const ch = makeChannel();
    const err429 = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error & { retryAfterMs?: number };
    expect(err429.retryAfterMs).toBe(7000);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: false, description: `bad token ${VALID_TOKEN}` }),
    });
    const errOkFalse = (await ch.send(BASE_EVENT).catch((e: unknown) => e)) as Error & { retryable?: boolean };
    expect(errOkFalse.message).toContain('ok=false');
    expect(errOkFalse.message).not.toContain(VALID_TOKEN);
    expect(errOkFalse.retryable).toBe(false);
  });

  it('validates botToken format and syncs manifest version', async () => {
    const bad = createTelegramChannel({ botToken: '123/evil?x=1', chatId: '-1001' }, 'tg');
    expect(bad.isAvailable()).toBe(false);
    await expect(bad.send(BASE_EVENT)).rejects.toThrow('invalid bot token format');
    expect(createTelegramChannel({ botToken: 'has space', chatId: '-1001' }, 'tg').isAvailable()).toBe(false);
    expect(createTelegramChannel({ botToken: 'test-token', chatId: '-1001' }, 'tg').isAvailable()).toBe(true);
    expect(manifest.version).toBe('2.123.0');
  });
});
