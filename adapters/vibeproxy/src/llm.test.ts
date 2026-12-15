import { afterEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/sdk/errors';
import { manifest, VIBEPROXY_MODEL_CONFIG_KEY } from './manifest.js';
import { VibeProxyLLM } from './llm.js';

describe('VibeProxy provider errors', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requires a configured model and reports the catalogued platform config error', () => {
    expect(manifest.id).toBe('@kb-labs/adapters-vibeproxy');
    expect(manifest.configSchema?.model).not.toHaveProperty('default');
    expect(manifest.configSchema?.model).toMatchObject({ required: true });

    try {
      new VibeProxyLLM({ baseURL: 'http://127.0.0.1:8317' });
      throw new Error('expected missing model to fail');
    } catch (error) {
    expect(error).toMatchObject(createErrorEnvelope('KB_ADAPTER_CONFIG_REQUIRED', {
        details: {
          path: `platform.adapterOptions.llm.${VIBEPROXY_MODEL_CONFIG_KEY}`,
          nextCommand: ['kb', 'config', 'set', '--scope', 'platform', `platform.adapterOptions.llm.${VIBEPROXY_MODEL_CONFIG_KEY}`, '<model>'].join(' '),
        },
        cause: 'Required adapter option is missing.',
      }));
    }
  });


  it('aborts an active provider request when the execution signal is cancelled', async () => {
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener('abort', () => reject(requestSignal?.reason), { once: true });
      });
    }));
    const adapter = new VibeProxyLLM({ baseURL: 'http://provider.test', apiKey: 'fixture-key', model: 'fixture-model' });
    const controller = new AbortController();
    const pending = adapter.complete('cancel this request', { signal: controller.signal });

    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort(new DOMException('cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestSignal?.aborted).toBe(true);
  });

  // case: S-368.2
  it('sends effort to the Messages API only when explicitly supported', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'routed-model',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const defaultAdapter = new VibeProxyLLM({ model: 'fixture-model' });
    expect(defaultAdapter.getProtocolCapabilities().reasoningEfforts).toEqual([]);
    await expect(defaultAdapter.complete('hello', { reasoningEffort: 'high' })).rejects.toThrow('reasoning effort');
    expect(fetchMock).not.toHaveBeenCalled();

    const adapter = new VibeProxyLLM({ model: 'fixture-model', reasoningEffortSupported: true });
    expect(adapter.getProtocolCapabilities().reasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(adapter.getProtocolCapabilities({ model: 'other' }).reasoningEfforts).toEqual([]);
    await expect(adapter.complete('hello', { model: 'other', reasoningEffort: 'medium' })).rejects.toThrow('reasoning effort');
    await adapter.complete('hello', { model: 'fixture-model', reasoningEffort: 'medium' });
    const request = fetchMock.mock.calls[0];
    expect(request).toBeDefined();
    const init = request?.[1];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'fixture-model', output_config: { effort: 'medium' },
    });
  });

  // case: S-189.5
  it('preserves an authentication response status for Gateway error classification', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      type: 'error',
      error: { type: 'authentication_error', message: 'The mock provider rejected the journey API key.' },
    }), { status: 401 })));
    const adapter = new VibeProxyLLM({ baseURL: 'http://provider.test', apiKey: 'fixture-key', model: 'fixture-model' });

    await expect(adapter.complete('journey-provider-401')).rejects.toMatchObject({ status: 401 });
  });

  // case: S-189.5
  it('yields a Messages stream chunk before surfacing its terminal provider error', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"fixture","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
      'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"The mock provider is temporarily unavailable."}}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const adapter = new VibeProxyLLM({ baseURL: 'http://provider.test', apiKey: 'fixture-key', model: 'fixture-model' });
    const stream = adapter.stream('journey-provider-stream-error')[Symbol.asyncIterator]();

    await expect(stream.next()).resolves.toEqual({ value: 'partial', done: false });
    await expect(stream.next()).rejects.toThrow('The mock provider is temporarily unavailable.');
  });
  // case: S-364.18
  it('streams report answer deltas from a single tool request and retains the complete tool call', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    const fetchMock = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });
    const chunks: string[] = [];
    const options = { tools: [{ name: 'report', description: 'Report', inputSchema: {} }],
      onTextDelta: (chunk: string) => chunks.push(chunk), streamToolText: { toolName: 'report', field: 'answer' } };
    const pending = adapter.chatWithTools([{ role: 'user', content: 'hello' }], options);
    const send = (payload: unknown) => source.enqueue(encoder.encode('data: ' + JSON.stringify(payload) + '\n\n'));
    send({ type: 'message_start', message: { model: 'fixture-model', usage: { input_tokens: 3 } } });
    send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'report', input: {} } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"answer":"Hello' } });
    await vi.waitFor(() => expect(chunks.join('')).toBe('Hello'));
    send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' world","confidence":0.9}' } });
    send({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
    send({ type: 'message_stop' });
    source.close();
    const response = await pending;
    expect(chunks.join('')).toBe('Hello world');
    expect(response.toolCalls?.[0]).toMatchObject({ id: 'tool-1', name: 'report', input: { answer: 'Hello world', confidence: 0.9 } });
    expect(response.usage).toMatchObject({ promptTokens: 3, completionTokens: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  // case: S-364.18
  it('rejects truncated tool streams without executing a partial call', async () => {
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'write_file', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"answer":"private"}' } },
    ].map(event => 'data:' + JSON.stringify(event) + '\n\n').join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } })));
    const chunks: string[] = [];
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });
    await expect(adapter.chatWithTools([{ role: 'user', content: 'hello' }], {
      tools: [], onTextDelta: chunk => chunks.push(chunk), streamToolText: { toolName: 'report', field: 'answer' },
    })).rejects.toThrow('message_stop');
    expect(chunks).toEqual([]);
  });
  // case: S-364.18
  it('decodes split JSON escapes only for the selected tool field', async () => {
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'finish', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text":"Line' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '\\' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'nTwo"}' } },
      { type: 'message_stop' },
    ].map(event => 'data:' + JSON.stringify(event) + '\n\n').join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } })));
    const chunks: string[] = [];
    const response = await new VibeProxyLLM({ model: 'fixture-model' }).chatWithTools([], {
      tools: [], onTextDelta: chunk => chunks.push(chunk), streamToolText: { toolName: 'finish', field: 'text' },
    });
    expect(chunks.join('')).toBe('Line\nTwo');
    expect(response.toolCalls?.[0]?.input).toEqual({ text: 'Line\nTwo' });
  });
});
