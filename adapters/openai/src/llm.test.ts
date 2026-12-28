import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { AdapterCredentialsMissingError } from '@kb-labs/sdk';
import { OpenAILLM, type OpenAILLMConfig } from './llm.js';
import { OpenAIEmbeddings } from './embeddings.js';

describe('OpenAILLM credentials', () => {
  // case: S-370.1
  it('distinguishes missing cache statistics from reported zero', async () => {
    const adapter = new OpenAILLM({ apiKey: 'test-key' });
    const client = Reflect.get(adapter, 'client') as { chat: { completions: { create: (...args: unknown[]) => Promise<unknown> } } };
    const create = vi.spyOn(client.chat.completions, 'create');
    create.mockResolvedValueOnce({ model: 'test', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 1 } });
    create.mockResolvedValueOnce({ model: 'test', choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } });
    expect((await adapter.complete('test')).usage.cacheReadTokens).toBeUndefined();
    expect((await adapter.complete('test')).usage.cacheReadTokens).toBe(0);
  });
  // case: S-368.1
  it('advertises and forwards reasoning effort only when explicitly enabled', async () => {
    const disabled = new OpenAILLM({ apiKey: 'test-key' });
    expect(disabled.getProtocolCapabilities().reasoningEfforts).toEqual([]);
    await expect(disabled.complete('test', { reasoningEffort: 'high' })).rejects.toThrow(/reasoning effort/i);
    const enabled = new OpenAILLM({ apiKey: 'test-key', reasoningEffortSupported: true });
    expect(enabled.getProtocolCapabilities().reasoningEfforts).toEqual(['low', 'medium', 'high']);
    const client = Reflect.get(enabled, 'client') as { chat: { completions: { create: (...args: unknown[]) => Promise<unknown> } } };
    const create = vi.spyOn(client.chat.completions, 'create').mockRejectedValue(new Error('mock transport'));
    await expect(enabled.chatWithTools([{ role: 'user', content: 'test' }], {
      tools: [], reasoningEffort: 'high',
    })).rejects.toThrow('mock transport');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ reasoning_effort: 'high' }), expect.any(Object));
  });
  afterEach(() => vi.unstubAllEnvs());

  // case: S-368.1
  it('does not advertise or send effort for an unconfigured model override', async () => {
    const adapter = new OpenAILLM({ apiKey: 'test-key', model: 'configured', reasoningEffortSupported: true });
    expect(adapter.getProtocolCapabilities({ model: 'configured' }).reasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(adapter.getProtocolCapabilities({ model: 'other' }).reasoningEfforts).toEqual([]);
    await expect(adapter.complete('test', { model: 'other', reasoningEffort: 'high' })).rejects.toThrow(/reasoning effort/i);
  });

  it('exports the adapter manifest from the configured llm subpath', async () => {
    const llm = await import('./llm.js');

    expect(llm.manifest).toMatchObject({ id: 'openai-llm', implements: ['ILLM', 'IEmbeddings'] });
  });

  // case: S-054.8
  it('fails before sending a completion request when no API key is configured', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const adapter = new OpenAILLM();

    await expect(adapter.complete('secret prompt')).rejects.toBeInstanceOf(AdapterCredentialsMissingError);
  });

  // case: S-054.8
  it('fails before opening a stream when no API key is configured', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const adapter = new OpenAILLM();
    const stream = adapter.stream('secret prompt')[Symbol.asyncIterator]();

    await expect(stream.next()).rejects.toBeInstanceOf(AdapterCredentialsMissingError);
  });

  // case: S-054.8
  it('accepts a configured API key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const adapter = new OpenAILLM();
    expect(adapter.getProtocolCapabilities().stream.supported).toBe(true);
  });


  it('passes execution cancellation to the actual OpenAI request', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const adapter = new OpenAILLM();
    const client = Reflect.get(adapter, 'client') as { chat: { completions: { create: (...args: unknown[]) => Promise<unknown> } } };
    const create = vi.spyOn(client.chat.completions, 'create').mockRejectedValue(new DOMException('cancelled', 'AbortError'));
    const controller = new AbortController();

    await expect(adapter.complete('cancel this request', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), { signal: controller.signal });
  });

  // case: S-054.1
  it('uses the manifest model as the constructor default', async () => {
    const { manifest } = await import('./manifest.js');
    const adapter = new OpenAILLM({ apiKey: 'test-key' });

    expect(Reflect.get(adapter, 'model')).toBe(manifest.configSchema?.model?.default);
    expectTypeOf<OpenAILLMConfig>().toHaveProperty('model');
    expectTypeOf<'defaultModel' extends keyof OpenAILLMConfig ? true : false>().toEqualTypeOf<false>();
  });

  it('rejects whitespace-only API keys', async () => {
    const adapter = new OpenAILLM({ apiKey: '   ' });
    await expect(adapter.complete('hello')).rejects.toBeInstanceOf(AdapterCredentialsMissingError);
  });

  it('omits empty tools array and skips malformed tool-call JSON without console.warn', async () => {
    const adapter = new OpenAILLM({ apiKey: 'test-key' });
    const client = Reflect.get(adapter, 'client') as { chat: { completions: { create: (...args: unknown[]) => Promise<unknown> } } };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const create = vi.spyOn(client.chat.completions, 'create').mockResolvedValueOnce({
      model: 'test',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          content: '',
          tool_calls: [
            { id: 'tc-bad', type: 'function', function: { name: 'bad', arguments: '{not-json' } },
            { id: 'tc-ok', type: 'function', function: { name: 'good', arguments: '{"ok":true}' } },
          ],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });

    try {
      const response = await adapter.chatWithTools([{ role: 'user', content: 'hi' }], { tools: [] });
      const sentBody = create.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(sentBody).not.toHaveProperty('tools');
      expect(response.toolCalls).toEqual([{ id: 'tc-ok', name: 'good', input: { ok: true } }]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('OpenAIEmbeddings credentials', () => {
  afterEach(() => vi.unstubAllEnvs());

  // case: S-054.24
  it('constructs without credentials and fails with a typed error on the first request', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    const adapter = new OpenAIEmbeddings();

    await expect(adapter.embed('hello')).rejects.toMatchObject({
      code: 'KB_ADAPTER_CREDENTIALS_MISSING',
      details: {
        service: 'embeddings',
        credential: 'OPENAI_API_KEY',
        path: 'platform.adapterOptions.embeddings.apiKey',
      },
    });
  });

  // case: S-054.24
  it('declares the embeddings catalogue default and optional key diagnostics', async () => {
    const { manifest } = await import('./manifest.js');
    const { manifest: embeddingsManifest } = await import('./embeddings-manifest.js');

    expect(manifest.defaultFor).toEqual({ llm: ['llm'], embeddings: ['embeddings'] });
    expect(embeddingsManifest.configSchema?.apiKey).toMatchObject({
      required: true,
      secret: true,
      env: 'OPENAI_API_KEY',
    });
    expect(manifest.configSchema?.apiKey?.doctor?.map(({ slot }) => slot)).toEqual(['llm', 'embeddings']);
  });
});
