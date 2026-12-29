import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestServicesFixture,
  resolveLiveContractTarget,
  type InstanceInfo,
  type TestServicesFixture,
} from '@kb-labs/testing-doubles';
import { OpenAIEmbeddings, type OpenAIEmbeddingsConfig } from './embeddings.js';
import { OpenAILLM } from './llm.js';

const ALLOWED_EMBED_MODELS = new Set<NonNullable<OpenAIEmbeddingsConfig['model']>>([
  'text-embedding-3-small',
  'text-embedding-3-large',
  'text-embedding-ada-002',
]);

function resolveLiveEmbedModel(raw: string | undefined): NonNullable<OpenAIEmbeddingsConfig['model']> {
  const candidate = raw?.trim() || 'text-embedding-3-small';
  if (!ALLOWED_EMBED_MODELS.has(candidate as NonNullable<OpenAIEmbeddingsConfig['model']>)) {
    throw new Error(
      `Unsupported KB_LIVE_OPENAI_EMBED_MODEL "${candidate}". Expected one of: ${[...ALLOWED_EMBED_MODELS].join(', ')}`,
    );
  }
  return candidate as NonNullable<OpenAIEmbeddingsConfig['model']>;
}

const liveTarget = resolveLiveContractTarget('openai', ['KB_LIVE_OPENAI_API_KEY'] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('OpenAI adapter protocol double integration', () => {
  let fixture: TestServicesFixture | undefined;
  let defaultLLM: InstanceInfo | undefined;
  let toolCallLLM: InstanceInfo | undefined;
  let baseURL: string;
  let apiKey: string;
  let model: string;
  let embedModel: OpenAIEmbeddingsConfig['model'];

  beforeAll(async () => {
    if (liveTarget.mode === 'live') {
      baseURL = (process.env.KB_LIVE_OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
      apiKey = liveTarget.env.KB_LIVE_OPENAI_API_KEY;
      model = process.env.KB_LIVE_OPENAI_MODEL?.trim() || 'gpt-4o-mini';
      embedModel = resolveLiveEmbedModel(process.env.KB_LIVE_OPENAI_EMBED_MODEL);
      return;
    }

    fixture = await createTestServicesFixture();
    defaultLLM = await fixture.acquire({
      kind: 'llm',
      name: 'openai-default',
      config: { apiKey: 'openai-secret-test-key' },
    });
    toolCallLLM = await fixture.acquire({
      kind: 'llm',
      name: 'openai-tool-call',
      config: {
        apiKey: 'openai-tool-secret-key',
        scenario: 'tool-call-then-answer',
      },
    });
    baseURL = `${defaultLLM.url}/v1`;
    apiKey = defaultLLM.env.OPENAI_API_KEY!;
    model = 'test-model';
    embedModel = undefined;
  }, 30_000);

  afterAll(async () => {
    await fixture?.dispose();
  });

  it('completes text, returns usage tokens, and redacts authorization in events', async () => {
    if (!isLive) {
      await fixture!.pool.client.clearEvents(defaultLLM!.id);
      expect(apiKey).toBe('openai-secret-test-key');
    }

    const llm = new OpenAILLM({ baseURL, apiKey, model });

    const response = await llm.complete(
      isLive ? 'Reply with the single word ok.' : 'hello openai protocol double',
      { maxTokens: isLive ? 16 : 128 },
    );

    if (isLive) {
      expect(response.content.trim().length).toBeGreaterThan(0);
    } else {
      expect(response.content).toBe('echo: hello openai protocol double');
      expect(response.model).toBe('test-model');
    }
    expect(response.usage.promptTokens).toBeGreaterThan(0);
    expect(response.usage.completionTokens).toBeGreaterThan(0);

    if (!isLive) {
      const events = await fixture!.pool.client.events(defaultLLM!.id, {
        method: 'POST',
        pathPrefix: '/v1/chat/completions',
      });
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.status).toBe(200);
      expect(event.headers?.authorization).toBe('[REDACTED]');
      expect(JSON.stringify(event)).not.toContain(apiKey);
    }
  });

  it('streams OpenAI SSE deltas until [DONE]', async () => {
    const llm = new OpenAILLM({ baseURL, apiKey, model });

    const prompt = isLive
      ? 'Reply with two words: hello world.'
      : 'stream this openai message across multiple SSE chunks';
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
    const llm = new OpenAILLM({
      baseURL: `${toolCallLLM!.url}/v1`,
      apiKey: toolCallLLM!.env.OPENAI_API_KEY,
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
    expect(toolCall.id).toBe('call_test_1');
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

  it('produces deterministic vectors for embed() and embedBatch()', async () => {
    if (!isLive) {
      await fixture!.pool.client.clearEvents(defaultLLM!.id);
    }

    const embeddings = new OpenAIEmbeddings({
      baseURL,
      apiKey,
      ...(embedModel ? { model: embedModel } : {}),
    });

    const alphaFirst = await embeddings.embed('alpha');
    expect(alphaFirst.length).toBeGreaterThan(0);
    expect(alphaFirst.every((v) => Number.isFinite(v))).toBe(true);
    expect(alphaFirst.some((v) => v !== 0)).toBe(true);

    if (!isLive) {
      const alphaSecond = await embeddings.embed('alpha');
      const beta = await embeddings.embed('beta');
      expect(alphaFirst).toEqual(alphaSecond);
      expect(alphaFirst).not.toEqual(beta);

      const batch = await embeddings.embedBatch(['alpha', 'beta', 'alpha']);
      expect(batch).toHaveLength(3);
      expect(batch[0]).toEqual(alphaFirst);
      expect(batch[1]).toEqual(beta);
      expect(batch[2]).toEqual(alphaFirst);
      expect(batch[0]).not.toEqual(batch[1]);

      const events = await fixture!.pool.client.events(defaultLLM!.id, {
        method: 'POST',
        pathPrefix: '/v1/embeddings',
      });
      expect(events).toHaveLength(4);
      for (const event of events) {
        expect(event.status).toBe(200);
        expect(event.headers?.authorization).toBe('[REDACTED]');
      }
      return;
    }

    const batch = await embeddings.embedBatch(['alpha', 'beta', 'alpha']);
    expect(batch).toHaveLength(3);
    for (const vec of batch) {
      expect(vec).toHaveLength(alphaFirst.length);
      expect(vec.every((v) => Number.isFinite(v))).toBe(true);
      expect(vec.some((v) => v !== 0)).toBe(true);
    }
  });

  it('rejects a wrong apiKey with HTTP 401 and redacts authorization', async () => {
    if (!isLive) {
      await fixture!.pool.client.clearEvents(defaultLLM!.id);
    }

    const llm = new OpenAILLM({
      baseURL,
      apiKey: 'wrong-openai-key',
      model,
    });

    await expect(llm.complete('should fail auth', { maxTokens: isLive ? 8 : 128 })).rejects.toMatchObject({
      status: 401,
    });

    if (!isLive) {
      const events = await fixture!.pool.client.events(defaultLLM!.id, {
        method: 'POST',
        pathPrefix: '/v1/chat/completions',
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.status).toBe(401);
      expect(events[0]!.headers?.authorization).toBe('[REDACTED]');
      expect(JSON.stringify(events[0]!)).not.toContain('wrong-openai-key');
    }
  });
});
