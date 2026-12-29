import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  resolveLiveContractTarget,
  startTestServicesPool,
  type InstanceInfo,
  type TestServicesPool,
} from '@kb-labs/sdk/testing';
import { createTelegramChannel } from './index.js';
import type { NotificationEvent } from '@kb-labs/sdk/adapters';

const BASE_EVENT: NotificationEvent = {
  id: 'tg-double-event-1',
  title: '<script>alert("x")</script>',
  body: 'a & b > c',
  severity: 'warn',
  emittedAt: Date.now(),
};

const liveTarget = resolveLiveContractTarget('telegram', [
  'KB_LIVE_TELEGRAM_BOT_TOKEN',
  'KB_LIVE_TELEGRAM_CHAT_ID',
] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('TelegramChannel protocol-double integration', () => {
  let pool: TestServicesPool | undefined;
  let instance: InstanceInfo | undefined;
  let botToken: string;
  let chatId: string;
  let apiBaseUrl: string | undefined;

  beforeAll(async () => {
    if (liveTarget.mode === 'live') {
      botToken = liveTarget.env.KB_LIVE_TELEGRAM_BOT_TOKEN;
      chatId = liveTarget.env.KB_LIVE_TELEGRAM_CHAT_ID;
      apiBaseUrl = process.env.KB_LIVE_TELEGRAM_API_BASE_URL?.trim() || undefined;
      return;
    }

    pool = await startTestServicesPool();
    instance = await pool.client.acquire({ kind: 'telegram', name: 'telegram-adapter-test' });
    botToken = instance.env.TELEGRAM_BOT_TOKEN!;
    chatId = instance.env.TELEGRAM_CHAT_ID!;
    apiBaseUrl = instance.env.TELEGRAM_API_BASE_URL;
  }, 60_000);

  afterAll(async () => {
    if (pool && instance) {
      await pool.client.release(instance.id).catch(() => undefined);
      await pool.stop();
    }
  });

  beforeEach(async () => {
    if (pool && instance) {
      await pool.client.setFaults(instance.id, []);
      await pool.client.clearEvents(instance.id);
    }
  });

  it('sends HTML-escaped message and redacts bot token in recorded events', async () => {
    const channel = createTelegramChannel(
      { botToken, chatId, apiBaseUrl },
      'tg-double',
    );

    await channel.send(BASE_EVENT);

    if (!isLive) {
      const events = await pool!.client.events(instance!.id, { method: 'POST' });
      expect(events).toHaveLength(1);
      const ev = events[0]!;
      expect(ev.status).toBe(200);
      expect(ev.path).toBe('/bot[REDACTED]/sendMessage');
      expect(ev.path).not.toContain(botToken);

      const payload = JSON.parse(ev.requestBody ?? '{}') as {
        chat_id?: string;
        parse_mode?: string;
        text?: string;
      };
      expect(payload.chat_id).toBe(chatId);
      expect(payload.parse_mode).toBe('HTML');
      expect(payload.text).toContain('<b>&lt;script&gt;alert("x")&lt;/script&gt;</b>');
      expect(payload.text).toContain('a &amp; b &gt; c');
    }
  });

  it('rejects wrong bot token with non-retryable 401', async () => {
    const wrongChannel = createTelegramChannel(
      {
        botToken: '999999:WRONG_TOKEN_VALUE',
        chatId,
        apiBaseUrl,
      },
      'tg-wrong',
    );

    const err = (await wrongChannel.send(BASE_EVENT).catch((e: unknown) => e)) as Error & {
      retryable?: boolean;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('401');
    expect(err.message).not.toContain('999999:WRONG_TOKEN_VALUE');
    expect(err.retryable).toBe(false);
  });

  it.skipIf(isLive)('surfaces retryAfterMs on injected one-shot 429 and succeeds on retry', async () => {
    await pool!.client.setFaults(instance!.id, [
      {
        name: 'tg-429-once',
        method: 'POST',
        status: 429,
        retryAfterMs: 3000,
        once: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ok: false,
          description: 'Too Many Requests: retry after 3',
          parameters: { retry_after: 3 },
        }),
      },
    ]);

    const channel = createTelegramChannel(
      { botToken, chatId, apiBaseUrl },
      'tg-retry',
    );

    const err = (await channel.send(BASE_EVENT).catch((e: unknown) => e)) as Error & {
      retryable?: boolean;
      retryAfterMs?: number;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('429');
    expect(err.retryable).not.toBe(false);
    expect(err.retryAfterMs).toBe(3000);

    await expect(channel.send(BASE_EVENT)).resolves.toBeUndefined();

    const events = await pool!.client.events(instance!.id, { method: 'POST' });
    expect(events).toHaveLength(2);
    expect(events[0]?.status).toBe(429);
    expect(events[1]?.status).toBe(200);
  });

  it.skipIf(isLive)('keeps injected 500 errors retryable', async () => {
    await pool!.client.setFaults(instance!.id, [
      {
        name: 'tg-500-once',
        method: 'POST',
        status: 500,
        once: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: false, description: 'Internal Server Error' }),
      },
    ]);

    const channel = createTelegramChannel(
      { botToken, chatId, apiBaseUrl },
      'tg-500',
    );

    const err = (await channel.send(BASE_EVENT).catch((e: unknown) => e)) as Error & {
      retryable?: boolean;
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('500');
    expect(err.retryable).not.toBe(false);
  });
});
