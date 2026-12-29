import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestServicesFixture,
  resolveLiveContractTarget,
  type InstanceInfo,
  type TestServicesFixture,
} from '@kb-labs/testing-doubles';
import { VibeProxyLLM } from './llm.js';

const liveTarget = resolveLiveContractTarget('vibeproxy', [
  'KB_LIVE_VIBEPROXY_API_KEY',
  'KB_LIVE_VIBEPROXY_BASE_URL',
] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('VibeProxyLLM protocol double integration', () => {
  let fixture: TestServicesFixture | undefined;
  let defaultLLM: InstanceInfo | undefined;
  let toolCallLLM: InstanceInfo | undefined;
  let baseURL: string;
  let apiKey: string;
  let model: string;

  beforeAll(async () => {
    if (liveTarget.mode === 'live') {
      baseURL = liveTarget.env.KB_LIVE_VIBEPROXY_BASE_URL.replace(/\/+$/, '');
      apiKey = liveTarget.env.KB_LIVE_VIBEPROXY_API_KEY;
      model = process.env.KB_LIVE_VIBEPROXY_MODEL?.trim() || 'claude-haiku-4-5';
      return;
    }

    fixture = await createTestServicesFixture();
    defaultLLM = await fixture.acquire({
      kind: 'llm',
      name: 'vibeproxy-default',
      config: { apiKey: 'vibe-secret-test-key' },
    });
    toolCallLLM = await fixture.acquire({
      kind: 'llm',
      name: 'vibeproxy-tool-call',
      config: {
        apiKey: 'vibe-tool-secret-key',
        scenario: 'tool-call-then-answer',
      },
    });
    baseURL = defaultLLM.url;
    apiKey = defaultLLM.env.VIBEPROXY_API_KEY!;
    model = 'test-model';
  }, 30_000);

  afterAll(async () => {
    await fixture?.dispose();
  });

  it('completes text, returns usage tokens, and redacts auth headers in events', async () => {
    if (!isLive) {
      await fixture!.pool.client.clearEvents(defaultLLM!.id);
      expect(apiKey).toBe('vibe-secret-test-key');
    }

    const llm = new VibeProxyLLM({ baseURL, apiKey, model });

    const response = await llm.complete(
      isLive ? 'Reply with the single word ok.' : 'hello vibeproxy protocol double',
      { maxTokens: isLive ? 16 : 128 },
    );

    if (isLive) {
      expect(response.content.trim().length).toBeGreaterThan(0);
      expect(response.usage.providerUsage?.stopReason).toBeTruthy();
    } else {
      expect(response.content).toBe('echo: hello vibeproxy protocol double');
      expect(response.model).toBe('test-model');
      expect(response.usage.providerUsage?.stopReason).toBe('end_turn');
    }
    expect(response.usage.promptTokens).toBeGreaterThan(0);
    expect(response.usage.completionTokens).toBeGreaterThan(0);

    if (!isLive) {
      const events = await fixture!.pool.client.events(defaultLLM!.id, {
        method: 'POST',
        pathPrefix: '/v1/messages',
      });
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.status).toBe(200);
      expect(event.headers?.['x-api-key']).toBe('[REDACTED]');
      if (event.headers?.authorization !== undefined) {
        expect(event.headers.authorization).toBe('[REDACTED]');
      }
      expect(JSON.stringify(event)).not.toContain(apiKey);
    }
  });

  it('streams Anthropic SSE deltas into non-empty chunks', async () => {
    const llm = new VibeProxyLLM({ baseURL, apiKey, model });

    const prompt = isLive
      ? 'Reply with two words: hello world.'
      : 'stream this message across multiple SSE chunks please';
    const chunks: string[] = [];
    for await (const chunk of llm.stream(prompt, { maxTokens: isLive ? 16 : 128 })) {
      chunks.push(chunk);
    }

    if (isLive) {
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.join('').trim().length).toBeGreaterThan(0);
    } else {
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => chunk.length > 0)).toBe(true);
      expect(chunks.join('')).toBe(`echo: ${prompt}`);
    }
  });

  it.skipIf(isLive)('handles multi-turn tool calling with tool-call-then-answer scenario', async () => {
    const llm = new VibeProxyLLM({
      baseURL: toolCallLLM!.url,
      apiKey: toolCallLLM!.env.VIBEPROXY_API_KEY,
      model: 'test-model',
    });

    const tools = [
      {
        name: 'lookup_info',
        description: 'Look up information by query',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    ];

    const turn1 = await llm.chatWithTools(
      [{ role: 'user', content: 'Look up info for me' }],
      { tools, toolChoice: 'auto', maxTokens: 128 },
    );

    expect(turn1.stopReason).toBe('tool_use');
    expect(turn1.toolCalls).toHaveLength(1);
    const toolCall = turn1.toolCalls![0]!;
    expect(toolCall.id).toBe('toolu_test_1');
    expect(toolCall.name).toBe('lookup_info');
    expect(toolCall.input).toEqual({ query: 'test' });

    const turn2 = await llm.chatWithTools(
      [
        { role: 'user', content: 'Look up info for me' },
        { role: 'assistant', content: turn1.content, toolCalls: turn1.toolCalls },
        { role: 'tool', toolCallId: toolCall.id, content: '42 is the answer' },
      ],
      { tools, toolChoice: 'auto', maxTokens: 128 },
    );

    expect(turn2.stopReason).toBe('end_turn');
    expect(turn2.toolCalls).toBeUndefined();
    expect(turn2.content).toBe('Final answer based on tool result: 42 is the answer');
  });

  it('rejects a wrong apiKey with HTTP 401', async () => {
    if (!isLive) {
      await fixture!.pool.client.clearEvents(defaultLLM!.id);
    }

    const llm = new VibeProxyLLM({
      baseURL,
      apiKey: 'wrong-api-key',
      model,
    });

    await expect(llm.complete('should fail auth', { maxTokens: isLive ? 8 : 128 })).rejects.toMatchObject({
      status: 401,
    });

    if (!isLive) {
      const events = await fixture!.pool.client.events(defaultLLM!.id, {
        method: 'POST',
        pathPrefix: '/v1/messages',
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.status).toBe(401);
      expect(events[0]!.headers?.['x-api-key']).toBe('[REDACTED]');
      expect(JSON.stringify(events[0]!)).not.toContain('wrong-api-key');
    }
  });

  it.skipIf(isLive)('surfaces a one-shot 429 fault and succeeds on the subsequent call', async () => {
    await fixture!.pool.client.clearEvents(defaultLLM!.id);
    await fixture!.pool.client.setFaults(defaultLLM!.id, [
      {
        name: 'rate-limit-once',
        method: 'POST',
        pathExact: '/v1/messages',
        status: 429,
        retryAfterMs: 1000,
        body: JSON.stringify({
          error: {
            type: 'rate_limit_error',
            message: 'rate limit exceeded',
          },
        }),
        once: true,
      },
    ]);

    const llm = new VibeProxyLLM({
      baseURL: defaultLLM!.url,
      apiKey: defaultLLM!.env.VIBEPROXY_API_KEY,
      model: 'test-model',
    });

    await expect(llm.complete('first call hits 429')).rejects.toMatchObject({
      status: 429,
    });

    const recovery = await llm.complete('second call succeeds');
    expect(recovery.content).toBe('echo: second call succeeds');

    const events = await fixture!.pool.client.events(defaultLLM!.id, {
      method: 'POST',
      pathPrefix: '/v1/messages',
    });
    expect(events).toHaveLength(2);
    expect(events[0]!.status).toBe(429);
    expect(events[0]!.faultApplied).toBe('rate-limit-once');
    expect(events[1]!.status).toBe(200);
  });
});
