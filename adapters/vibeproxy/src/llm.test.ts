import { afterEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope } from '@kb-labs/sdk/errors';
import { manifest, VIBEPROXY_MODEL_CONFIG_KEY } from './manifest.js';
import { VibeProxyLLM } from './llm.js';
import { partialToolText } from './tool-text-stream.js';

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
  // case: S-370.15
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
    send({ type: 'message_start', message: { model: 'fixture-model', usage: { input_tokens: 3, cache_read_input_tokens: 17, cache_creation_input_tokens: 2 } } });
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
    expect(response.usage).toMatchObject({ promptTokens: 22, cacheReadTokens: 17, cacheWriteTokens: 2, completionTokens: 5 });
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

  it('parses 100KB partialToolText linearly including trailing incomplete unicode escape', () => {
    const body = 'a'.repeat(100_000) + '\\n' + 'b'.repeat(1000) + '\\u00';
    const start = performance.now();
    const result = partialToolText(`{"answer":"${body}`, 'answer');
    const elapsedMs = performance.now() - start;

    expect(result.length).toBe(100_000 + 1 + 1000);
    expect(result.endsWith('\n' + 'b'.repeat(1000))).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
  });

  // case: S-491.5
  it('combines options.systemPrompt with multiple system messages and merges consecutive tool results', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      id: 'msg_2', type: 'message', role: 'assistant', model: 'fixture-model',
      content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 2, output_tokens: 1 },
    })));
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });

    await adapter.chatWithTools(
      [
        { role: 'system', content: 'sys-1' },
        { role: 'system', content: 'sys-2' },
        { role: 'user', content: 'run tools' },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'a', input: {} }, { id: 't2', name: 'b', input: {} }] },
        { role: 'tool', toolCallId: 't1', content: 'Missing path', metadata: { isError: true } },
        { role: 'tool', toolCallId: 't2', content: 'res-2' },
      ],
      { tools: [], systemPrompt: 'opt-sys' },
    );

    const payload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(payload.system).toBe('opt-sys\n\nsys-1\n\nsys-2');
    expect(payload.messages).toHaveLength(3);
    expect(payload.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'Missing path', is_error: true },
        { type: 'tool_result', tool_use_id: 't2', content: 'res-2' },
      ],
    });
  });

  it('rejects truncated stream() without message_stop and accepts data: without space and trailing EOF frame', async () => {
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'event:content_block_delta\ndata:{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const chunks: string[] = [];
    await expect(async () => {
      for await (const c of adapter.stream('hello')) { chunks.push(c); }
    }).rejects.toThrow('message_stop');
    expect(chunks).toEqual(['hi']);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      'event:content_block_delta\ndata:{"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\nevent:message_stop\ndata:{"type":"message_stop"}',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const okChunks: string[] = [];
    for await (const c of adapter.stream('hello')) { okChunks.push(c); }
    expect(okChunks).toEqual(['ok']);
    expect(manifest.capabilities?.streaming).toBe(true);
    expect(manifest.version).toBe('2.123.0');
  });

  it('rejects chatWithTools() when accumulated block bytes exceed MAX_ACCUMULATED_STREAM_BYTES', async () => {
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });
    const encoder = new TextEncoder();
    const bigChunk = 'a'.repeat(3 * 1024 * 1024);
    const frame = `event:content_block_delta\ndata:${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: bigChunk } })}\n\n`;
    const frames = [
      `event:content_block_start\ndata:${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      frame,
      frame,
      frame,
      frame,
      frame,
      frame,
      `event:message_stop\ndata:{"type":"message_stop"}\n\n`,
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of frames) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    await expect(
      adapter.chatWithTools(
        [{ role: 'user', content: 'big' }],
        { tools: [], streamToolText: { toolName: 'noop', field: 'answer' }, onTextDelta: () => {} },
      ),
    ).rejects.toThrow(/accumulated size/i);
  });

  // case: S-500.2
  it('extracts disjoint cached, cache-write 5m/1h, reasoning tokens, and verbatim costUsd across complete, chatWithTools, and stream', async () => {
    const adapter = new VibeProxyLLM({ model: 'fixture-model' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_u1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 100,
          output_tokens: 40,
          cache_read_input_tokens: 25,
          cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 5 },
          output_tokens_details: { reasoning_tokens: 9 },
          cost_usd: '0.001234567890123',
        },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_u2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'tool' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 50,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_5m_tokens: 3,
          cache_creation_1h_tokens: 7,
          reasoning_output_tokens: 4,
          cost_usd: 'NaN',
        },
      })));
    vi.stubGlobal('fetch', fetchMock);

    const completeResp = await adapter.complete('hi');
    expect(completeResp.costUsd).toBe(0.001234567890123);
    expect(completeResp.usage).toMatchObject({
      promptTokens: 140,
      completionTokens: 40,
      cacheReadTokens: 25,
      cacheWriteTokens: 15,
    });
    expect(completeResp.usage.providerUsage).toMatchObject({
      uncachedInputTokens: 100,
      promptIncludesCacheRead: true,
      promptIncludesCacheWrite: true,
      stopReason: 'end_turn',
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      reasoningTokens: 9,
      costUsd: '0.001234567890123',
    });

    const toolResp = await adapter.chatWithTools([{ role: 'user', content: 'hi' }], { tools: [] });
    expect(toolResp.costUsd).toBeUndefined();
    expect(toolResp.usage).toMatchObject({
      promptTokens: 60,
      completionTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 10,
    });
    expect(toolResp.usage.providerUsage).toMatchObject({
      uncachedInputTokens: 50,
      promptIncludesCacheRead: true,
      promptIncludesCacheWrite: true,
      cacheWrite5mTokens: 3,
      cacheWrite1hTokens: 7,
      reasoningTokens: 4,
    });
    expect(toolResp.usage.providerUsage).not.toHaveProperty('costUsd');

    const streamEvents = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","model":"claude-sonnet-4-5","usage":{"input_tokens":60,"output_tokens":0,"cache_read_input_tokens":12,"cache_creation":{"ephemeral_5m_input_tokens":6,"ephemeral_1h_input_tokens":2}}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":18,"output_tokens_details":{"reasoning_tokens":5},"cost_usd":"0.000500000000001"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(streamEvents, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const captured: unknown[] = [];
    const options = {
      metadata: { onUsage: (u: unknown) => captured.push(u) },
    } as Parameters<VibeProxyLLM['stream']>[1];
    const chunks: string[] = [];
    for await (const c of adapter.stream('hi', options)) {
      chunks.push(c);
    }
    expect(chunks).toEqual(['hi']);
    expect(captured).toEqual([
      expect.objectContaining({
        model: 'claude-sonnet-4-5',
        promptTokens: 80,
        completionTokens: 18,
        uncachedInputTokens: 60,
        promptIncludesCacheRead: true,
        promptIncludesCacheWrite: true,
        cacheReadTokens: 12,
        cacheWriteTokens: 8,
        cacheWrite5mTokens: 6,
        cacheWrite1hTokens: 2,
        reasoningTokens: 5,
        costUsd: '0.000500000000001',
      }),
    ]);

    const toolStreamEvents = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ts","model":"claude-sonnet-4-5","usage":{"input_tokens":45,"output_tokens":0,"cache_read_input_tokens":5,"cache_creation":{"ephemeral_5m_input_tokens":3}}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7,"cache_creation":{"ephemeral_1h_input_tokens":4},"output_tokens_details":{"reasoning_tokens":2},"cost_usd":"0.00075"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(toolStreamEvents, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const deltas: string[] = [];
    const streamedToolResp = await adapter.chatWithTools(
      [{ role: 'user', content: 'hi' }],
      { tools: [], onTextDelta: (d) => deltas.push(d) },
    );
    expect(deltas).toEqual(['ok']);
    expect(streamedToolResp.costUsd).toBe(0.00075);
    expect(streamedToolResp.usage).toMatchObject({
      promptTokens: 57,
      completionTokens: 7,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
    });
    expect(streamedToolResp.usage.providerUsage).toMatchObject({
      uncachedInputTokens: 45,
      promptIncludesCacheRead: true,
      promptIncludesCacheWrite: true,
      cacheWrite5mTokens: 3,
      cacheWrite1hTokens: 4,
      reasoningTokens: 2,
      costUsd: '0.00075',
    });
  });

  it('reports total promptTokens with explicit uncachedInputTokens and suppresses onUsage when streamed output lacks message_delta usage', async () => {
    const adapter = new VibeProxyLLM({
      baseURL: 'http://127.0.0.1:8317',
      apiKey: 'test-key',
      model: 'gpt-6-luna',
    });

    const partialStreamEvents = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_p1","model":"gpt-6-luna","usage":{"input_tokens":50,"output_tokens":0,"cache_read_input_tokens":20}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial output"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(partialStreamEvents, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const partialCaptured: unknown[] = [];
    const partialChunks: string[] = [];
    for await (const c of adapter.stream('hi', {
      metadata: { onUsage: (u: unknown) => partialCaptured.push(u) },
    } as Parameters<VibeProxyLLM['stream']>[1])) {
      partialChunks.push(c);
    }
    expect(partialChunks).toEqual(['partial output']);
    expect(partialCaptured).toEqual([]);

    const completeStreamEvents = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_p2","model":"gpt-6-luna","usage":{"input_tokens":50,"output_tokens":0,"cache_read_input_tokens":20}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(completeStreamEvents, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));
    const verifiedCaptured: unknown[] = [];
    for await (const _ of adapter.stream('hi', {
      metadata: { onUsage: (u: unknown) => verifiedCaptured.push(u) },
    } as Parameters<VibeProxyLLM['stream']>[1])) {
      // consume stream
    }
    expect(verifiedCaptured).toEqual([
      expect.objectContaining({
        promptTokens: 70,
        completionTokens: 4,
        uncachedInputTokens: 50,
        cacheReadTokens: 20,
        promptIncludesCacheRead: true,
        promptIncludesCacheWrite: true,
      }),
    ]);
  });
});

describe('Messages input accounting', () => {
  afterEach(() => vi.unstubAllGlobals());

  // case: S-370.15
  it.each([
    [{ cache_read_input_tokens: 4084 }, 4087, 4084],
    [{ cache_read_input_tokens: 21, cache_creation_input_tokens: 15 }, 39, 21],
    [{}, 3, undefined],
  ] as const)('counts each input component once for %j', async (extra, total, cached) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      model: 'fixture', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 5, ...extra },
    }))));
    const adapter = new VibeProxyLLM({ model: 'fixture' });
    const results = [await adapter.complete('test'),
      await adapter.chatWithTools([{role: 'user', content: 'test'}], {tools: []})];
    for (const result of results) {
      expect(result.usage).toMatchObject({ promptTokens: total, cacheReadTokens: cached, completionTokens: 5 });
    }
  });
});

describe('Messages model selection', () => {
  afterEach(() => vi.unstubAllGlobals());

  // case: S-293.6
  it('uses the selected effort for models routed through this adapter only', async () => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
      model: 'routed', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 5 },
    })));
    vi.stubGlobal('fetch', send);
    const config = { model: 'default', tierMapping: {
      small: [{ model: 'compact' }],
      medium: [{ model: 'balanced', adapter: manifest.id }],
      large: [{ model: 'other', adapter: 'external' }, { model: 'deep' }],
      extra: [{ model: 'unknown' }],
    }};
    const enabled = new VibeProxyLLM({ ...config, reasoningEffortSupported: true });
    const disabled = new VibeProxyLLM(config);
    for (const model of ['default', 'compact', 'balanced', 'deep']) {
      expect(disabled.getProtocolCapabilities({ model }).reasoningEfforts).toEqual([]);
      expect(enabled.getProtocolCapabilities({ model }).reasoningEfforts).toContain('high');
      await enabled.chatWithTools([{role: 'user', content: 'hello'}], { model, tools: [], reasoningEffort: 'high' });
      expect(JSON.parse(String(send.mock.lastCall?.[1]?.body))).toMatchObject({
        model, output_config: { effort: 'high' },
      });
    }
    for (const model of ['other', 'unknown', 'absent']) {
      await expect(enabled.complete('hello', { model, reasoningEffort: 'medium' })).rejects.toThrow('reasoning effort');
    }
    expect(send).toHaveBeenCalledTimes(4);
  });
});
