/**
 * @module @kb-labs/adapters-vibeproxy/llm
 * VibeProxy implementation of ILLM interface.
 * Connects to a local VibeProxy server that routes to configured model providers.
 */

import type {
  ILLM,
  LLMOptions,
  LLMResponse,
  LLMMessage,
  LLMToolCallOptions,
  LLMToolCallResponse,
  LLMTool,
  LLMToolCall,
  LLMProtocolCapabilities,
  LLMCapabilityOptions,
  LLMExecutionPolicy,
} from "@kb-labs/sdk/adapters";
import { createErrorEnvelope } from "@kb-labs/sdk/errors";
import { partialToolText } from './tool-text-stream.js';
import { manifest, VIBEPROXY_MODEL_CONFIG_KEY } from './manifest.js';

/**
 * Configuration for VibeProxy LLM adapter.
 */
export interface VibeProxyLLMConfig {
  /** Base URL for VibeProxy (defaults to http://localhost:8317) */
  baseURL?: string;
  /** API key (can be any string for VibeProxy) */
  apiKey?: string;
  /** Required model to use unless a request overrides it. */
  model?: string;
  /** Request timeout in ms (defaults to 120000) */
  timeout?: number;
  /** Default max output tokens when caller does not specify. Overrides the hardcoded 4096. */
  defaultMaxTokens?: number;
  /** Enable only when the proxy and all models routed through it support Messages output_config.effort. */
  reasoningEffortSupported?: boolean;
  /** Raw model routing options passed by the platform adapter loader. */
  tierMapping?: unknown;
}

/** Default max output tokens — avoids hitting the 4096 hardcoded limit mid-response. */
const DEFAULT_MAX_TOKENS = 16_384;
const MAX_SSE_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_ACCUMULATED_STREAM_BYTES = 16 * 1024 * 1024;

/**
 * VibeProxy Messages API request format.
 */
interface VibeProxyMessagesRequest {
  model: string;
  max_tokens: number;
  stream?: boolean;
  messages: Array<{
    role: "user" | "assistant";
    content:
      | string
      | Array<
          | { type: "text"; text: string }
          | { type: "tool_use"; id: string; name: string; input: unknown }
          | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }
        >;
  }>;
  system?: string;
  temperature?: number;
  output_config?: { effort: 'low' | 'medium' | 'high' };
  stop_sequences?: string[];
  tools?: Array<{
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
  }>;
  tool_choice?:
    | { type: "auto" }
    | { type: "any" }
    | { type: "tool"; name: string };
}

class VibeProxyHttpError extends Error {
  constructor(message: string, readonly status: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'VibeProxyHttpError';
  }
}

/**
 * VibeProxy Messages API response format.
 */
interface VibeProxyMessagesResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
  >;
  stop_reason: "end_turn" | "max_tokens" | "stop_sequence" | "tool_use";
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

// Messages separates fresh input, cache creation and cache reads.
// The platform uses total prompt size and a separate cache breakdown.
function messagesUsage({ usage, stop_reason }: VibeProxyMessagesResponse) {
  const writes = usage.cache_creation_input_tokens ?? 0;
  const reads = usage.cache_read_input_tokens ?? undefined;
  return {
    promptTokens: usage.input_tokens + writes + (reads ?? 0),
    completionTokens: usage.output_tokens,
    cacheReadTokens: reads,
    cacheWriteTokens: writes,
    providerUsage: { stopReason: stop_reason },
  };
}

/**
 * VibeProxy implementation of ILLM interface.
 * Supports multiple model providers through local VibeProxy server.
 */
export class VibeProxyLLM implements ILLM {
  private baseURL: string;
  private apiKey: string;
  private configuredModel: string;
  private timeout: number;
  private defaultMaxTokens: number;
  private readonly effortModels = new Set<string>();

  constructor(config: VibeProxyLLMConfig = {}) {
    this.baseURL =
      config.baseURL ?? process.env.VIBEPROXY_URL ?? "http://localhost:8317";
    this.apiKey =
      config.apiKey ?? process.env.VIBEPROXY_API_KEY ?? "any-string";
    if (!config.model?.trim()) {
      const optionPath = `platform.adapterOptions.llm.${VIBEPROXY_MODEL_CONFIG_KEY}`;
      const envelope = createErrorEnvelope("KB_ADAPTER_CONFIG_REQUIRED", {
        details: {
          path: optionPath,
          nextCommand: ['kb', 'config', 'set', '--scope', 'platform', optionPath, '<model>'].join(' '),
        },
        cause: "Required adapter option is missing.",
      });
      throw Object.assign(new Error(envelope.message, { cause: envelope.cause }), envelope);
    }
    this.configuredModel = config.model;
    this.timeout = config.timeout ?? 120000;
    this.defaultMaxTokens = config.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
    if (config.reasoningEffortSupported === true) {
      this.effortModels.add(this.configuredModel);
      const routes = config.tierMapping;
      if (routes && typeof routes === 'object') {
        for (const tier of ['small', 'medium', 'large']) {
          const entries: unknown = Object.getOwnPropertyDescriptor(routes, tier)?.value;
          if (!Array.isArray(entries)) { continue; }
          for (const entry of entries) {
            if (typeof entry?.model !== 'string' || !entry.model.trim()) { continue; }
            if (entry.adapter === undefined || entry.adapter === manifest.id) {
              this.effortModels.add(entry.model);
            }
          }
        }
      }
    }
  }

  getProtocolCapabilities(options?: LLMCapabilityOptions): LLMProtocolCapabilities {
    return {
      cache: {
        supported: true,
        protocol: "explicit_handle",
        scopes: ["prefix", "segments", "full_request"],
      },
      stream: { supported: true },
      reasoningEfforts: this.effortModels.has(options?.model ?? this.configuredModel) ? ['low', 'medium', 'high'] : [],
    };
  }

  private applyReasoningEffort(body: VibeProxyMessagesRequest, options?: LLMOptions): void {
    if (!options?.reasoningEffort) {return;}
    if (!this.getProtocolCapabilities({ model: options.model }).reasoningEfforts?.includes(options.reasoningEffort)) {
      throw new Error('Configured VibeProxy model does not support reasoning effort');
    }
    body.output_config = { effort: options.reasoningEffort };
  }

  /**
   * Make a request to VibeProxy.
   */
  private async request<T>(
    endpoint: string,
    body: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;

    try {
      const response = await fetch(`${this.baseURL}${endpoint}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          ...headers,
        },
        body: JSON.stringify(body),
        signal: requestSignal,
      });

      if (!response.ok) {throw await this.providerHttpError(response);}

      return response.json() as Promise<T>;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async providerHttpError(response: Response): Promise<VibeProxyHttpError> {
    const errorBody = await response.text();
    let message = response.statusText;
    if (errorBody) {
      try {
        const payload = JSON.parse(errorBody) as { error?: { message?: string } };
        message = payload.error?.message ?? response.statusText;
      } catch (cause) {
        return new VibeProxyHttpError(
          `VibeProxy error: ${response.statusText}`,
          response.status,
          cause,
        );
      }
    }
    return new VibeProxyHttpError(
      `VibeProxy error: ${message}`,
      response.status,
    );
  }

  private buildExecutionHeaders(execution?: LLMExecutionPolicy): Record<string, string> {
    const headers: Record<string, string> = {};
    const cache = execution?.cache;
    if (!cache) {
      return headers;
    }

    headers["x-kb-cache-mode"] = cache.mode ?? "prefer";
    if (cache.scope) {
      headers["x-kb-cache-scope"] = cache.scope;
    }
    if (typeof cache.ttlSec === "number") {
      headers["x-kb-cache-ttl-sec"] = String(cache.ttlSec);
    }
    if (cache.key) {
      headers["x-kb-cache-key"] = cache.key;
    }

    return headers;
  }

  private buildTraceHeaders(options?: LLMOptions): Record<string, string> {
    const trace = options?.metadata?.cacheDecisionTrace;
    if (!trace) {
      return {};
    }
    return {
      "x-kb-cache-decision": JSON.stringify(trace),
    };
  }

  private extractTextContent(response: VibeProxyMessagesResponse): string {
    return response.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");
  }

  private convertMessagesForTools(
    messages: LLMMessage[],
  ): {
    messages: VibeProxyMessagesRequest["messages"];
    systemPrompt?: string;
  } {
    const vibeProxyMessages: VibeProxyMessagesRequest["messages"] = [];
    const systemParts: string[] = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        if (msg.content) {
          systemParts.push(msg.content);
        }
        continue;
      }
      if (msg.role === "tool") {
        const block = {
          type: "tool_result" as const,
          tool_use_id: msg.toolCallId || "",
          content: msg.content,
          ...(msg.metadata?.isError === true ? { is_error: true } : {}),
        };
        const previous = vibeProxyMessages[vibeProxyMessages.length - 1];
        if (
          previous
          && previous.role === "user"
          && Array.isArray(previous.content)
          && previous.content.every((part) => part.type === "tool_result")
        ) {
          previous.content.push(block);
        } else {
          vibeProxyMessages.push({
            role: "user",
            content: [block],
          });
        }
        continue;
      }
      if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
        vibeProxyMessages.push({
          role: "assistant",
          content: this.toAssistantToolContent(msg),
        });
        continue;
      }
      vibeProxyMessages.push({
        role: msg.role as "user" | "assistant",
        content: msg.content,
      });
    }

    return {
      messages: vibeProxyMessages,
      systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    };
  }

  private toAssistantToolContent(
    message: LLMMessage,
  ): Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: unknown }
  > {
    const contentBlocks: Array<
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; input: unknown }
    > = [];

    if (message.content && message.content.trim()) {
      contentBlocks.push({
        type: "text",
        text: message.content,
      });
    }

    for (const toolCall of message.toolCalls ?? []) {
      contentBlocks.push({
        type: "tool_use",
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.input,
      });
    }
    return contentBlocks;
  }

  private buildToolChoice(
    toolChoice: LLMToolCallOptions["toolChoice"],
  ): VibeProxyMessagesRequest["tool_choice"] {
    if (toolChoice === "auto") {
      return { type: "auto" };
    }
    if (toolChoice === "required") {
      return { type: "any" };
    }
    if (toolChoice && typeof toolChoice === "object") {
      return { type: "tool", name: toolChoice.function.name };
    }
    return undefined;
  }

  private extractToolCalls(response: VibeProxyMessagesResponse): LLMToolCall[] {
    return response.content
      .filter(
        (
          c,
        ): c is {
          type: "tool_use";
          id: string;
          name: string;
          input: unknown;
        } => c.type === "tool_use",
      )
      .map((tc) => ({
        id: tc.id,
        name: tc.name,
        input: tc.input,
      }));
  }

  async complete(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    const model = options?.model ?? this.configuredModel;

    const requestBody: VibeProxyMessagesRequest = {
      model,
      max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
      messages: [{ role: "user", content: prompt }],
    };

    if (options?.systemPrompt) {
      requestBody.system = options.systemPrompt;
    }
    if (options?.temperature !== undefined) {
      requestBody.temperature = options.temperature;
    }
    if (options?.stop) {
      requestBody.stop_sequences = options.stop;
    }
    this.applyReasoningEffort(requestBody, options);

    const response = await this.request<VibeProxyMessagesResponse>(
      "/v1/messages",
      requestBody,
      {
        ...this.buildExecutionHeaders(options?.execution),
        ...this.buildTraceHeaders(options),
      },
      options?.signal,
    );

    return {
      content: this.extractTextContent(response),
      usage: messagesUsage(response),
      model: response.model,
    };
  }

  private parseSseFrame(rawFrame: string): { event?: string; data: string } {
    const lines = rawFrame.replace(/\r\n/g, "\n").split("\n");
    const eventLine = lines.find((line) => line.startsWith("event:"));
    const event = eventLine ? eventLine.slice(6).trimStart() : undefined;
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    return { event, data };
  }

  private parseSseJson<T>(data: string): T {
    try {
      return JSON.parse(data) as T;
    } catch (cause) {
      throw new Error("Invalid JSON in VibeProxy SSE stream.", { cause });
    }
  }

  async *stream(prompt: string, options?: LLMOptions): AsyncIterable<string> {
    const requestBody: VibeProxyMessagesRequest = {
      model: options?.model ?? this.configuredModel,
      max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
      messages: [{ role: "user", content: prompt }],
      stream: true,
    };
    if (options?.systemPrompt) {requestBody.system = options.systemPrompt;}
    if (options?.temperature !== undefined) {requestBody.temperature = options.temperature;}
    if (options?.stop) {requestBody.stop_sequences = options.stop;}
    this.applyReasoningEffort(requestBody, options);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    const requestSignal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let streamCompleted = false;
    try {
      const response = await fetch(`${this.baseURL}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          ...this.buildExecutionHeaders(options?.execution),
          ...this.buildTraceHeaders(options),
        },
        body: JSON.stringify(requestBody),
        signal: requestSignal,
      });
      if (!response.ok) {throw await this.providerHttpError(response);}
      if (!response.body) {
        throw new Error("VibeProxy stream response did not contain a body.");
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      let stopped = false;

      const processFrame = (rawFrame: string): string | undefined => {
        const { event, data } = this.parseSseFrame(rawFrame);
        if (!data) { return undefined; }
        const payload = this.parseSseJson<{
          type?: string;
          delta?: { type?: string; text?: string };
          error?: { message?: string };
        }>(data);
        if (event === "error" || payload.type === "error") {
          throw new Error(payload.error?.message ?? "VibeProxy stream failed.");
        }
        if (event === "message_stop" || payload.type === "message_stop") {
          stopped = true;
        }
        if (payload.type === "content_block_delta" && payload.delta?.type === "text_delta"
          && typeof payload.delta.text === "string") {
          return payload.delta.text;
        }
        return undefined;
      };

      while (true) {
        const result = await reader.read();
        pending += decoder.decode(result.value, { stream: !result.done });
        if (pending.length > MAX_SSE_PENDING_BYTES) {
          throw new Error(`VibeProxy SSE buffer exceeded ${MAX_SSE_PENDING_BYTES} bytes.`);
        }
        let boundary = /\r?\n\r?\n/.exec(pending);
        while (boundary) {
          const frame = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          const text = processFrame(frame);
          if (text !== undefined) { yield text; }
          boundary = /\r?\n\r?\n/.exec(pending);
        }
        if (result.done) {
          if (pending.trim()) {
            const text = processFrame(pending);
            if (text !== undefined) { yield text; }
          }
          break;
        }
      }
      if (!stopped) {
        throw new Error("VibeProxy stream ended before message_stop.");
      }
      streamCompleted = true;
    } finally {
      if (!streamCompleted) {
        await reader?.cancel().catch(() => undefined);
        controller.abort();
      }
      reader?.releaseLock();
      clearTimeout(timeoutId);
    }
  }

  private async requestToolStream(body: VibeProxyMessagesRequest, options: LLMToolCallOptions): Promise<VibeProxyMessagesResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeout);
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let streamCompleted = false;
    try {
      const response = await fetch(`${this.baseURL}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey,
          ...this.buildExecutionHeaders(options.execution), ...this.buildTraceHeaders(options) },
        body: JSON.stringify({ ...body, stream: true }), signal,
      });
      if (!response.ok) { throw await this.providerHttpError(response); }
      if (response.headers.get('content-type')?.includes('application/json')) {
        streamCompleted = true;
        return await response.json() as VibeProxyMessagesResponse;
      }
      if (!response.body) { throw new Error('VibeProxy stream response did not contain a body.'); }
      const result: VibeProxyMessagesResponse = {
        id: '', type: 'message', role: 'assistant', model: body.model, content: [],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
      };
      let stopped = false;
      const blocks = new Map<number, { type: 'text' | 'tool_use'; text: string; id: string; name: string; json: string; emitted: string; input: unknown }>();
      let accumulatedBytes = 0;
      const accept = (data: string) => {
        const event = this.parseSseJson<{
          type: string; index?: number;
          message?: { id?: string; model?: string; usage?: Partial<VibeProxyMessagesResponse['usage']> };
          content_block?: { type: string; text?: string; id?: string; name?: string; input?: unknown };
          delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: VibeProxyMessagesResponse['stop_reason'] };
          usage?: Partial<VibeProxyMessagesResponse['usage']>;
          error?: { message?: string };
        }>(data);
        if (event.type === 'error') { throw new Error(event.error?.message ?? 'VibeProxy stream failed.'); }
        if (event.type === 'message_stop') { stopped = true; }
        if (event.type === 'message_start') {
          result.id = event.message?.id ?? result.id;
          result.model = event.message?.model ?? result.model;
          Object.assign(result.usage, event.message?.usage);
        }
        if (event.type === 'message_delta') {
          result.stop_reason = event.delta?.stop_reason ?? result.stop_reason;
          Object.assign(result.usage, event.usage);
        }
        const index = event.index ?? 0;
        if (event.type === 'content_block_start' && event.content_block) {
          const block = event.content_block;
          if (block.type !== 'text' && block.type !== 'tool_use') { return; }
          blocks.set(index, { type: block.type, text: block.text ?? '', id: block.id ?? '',
            name: block.name ?? '', json: '', emitted: '', input: block.input ?? {} });
          if (block.type === 'text' && block.text) { options.onTextDelta?.(block.text); }
        }
        const block = blocks.get(index);
        if (!block) { return; }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && block.type === 'text') {
          const text = event.delta.text ?? '';
          accumulatedBytes += Buffer.byteLength(text, 'utf8');
          if (accumulatedBytes > MAX_ACCUMULATED_STREAM_BYTES) {
            throw new Error(`VibeProxy stream exceeded maximum accumulated size of ${MAX_ACCUMULATED_STREAM_BYTES} bytes.`);
          }
          block.text += text;
          if (text) { options.onTextDelta?.(text); }
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && block.type === 'tool_use') {
          const partial = event.delta.partial_json ?? '';
          accumulatedBytes += Buffer.byteLength(partial, 'utf8');
          if (accumulatedBytes > MAX_ACCUMULATED_STREAM_BYTES) {
            throw new Error(`VibeProxy stream exceeded maximum accumulated size of ${MAX_ACCUMULATED_STREAM_BYTES} bytes.`);
          }
          block.json += partial;
          if (options.streamToolText && block.name === options.streamToolText.toolName) {
            const answer = partialToolText(block.json, options.streamToolText.field);
            if (answer.startsWith(block.emitted) && answer.length > block.emitted.length) {
              options.onTextDelta?.(answer.slice(block.emitted.length));
              block.emitted = answer;
            }
          }
        }
      };
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const read = await reader.read();
        pending += decoder.decode(read.value, { stream: !read.done });
        if (pending.length > MAX_SSE_PENDING_BYTES) {
          throw new Error(`VibeProxy SSE buffer exceeded ${MAX_SSE_PENDING_BYTES} bytes.`);
        }
        let boundary = /\r?\n\r?\n/.exec(pending);
        while (boundary) {
          const frame = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          const { data } = this.parseSseFrame(frame);
          if (data) { accept(data); }
          boundary = /\r?\n\r?\n/.exec(pending);
        }
        if (read.done) {
          if (pending.trim()) {
            const { data } = this.parseSseFrame(pending);
            if (data) { accept(data); }
          }
          break;
        }
      }
      if (!stopped) { throw new Error('VibeProxy stream ended before message_stop.'); }
      for (const block of blocks.values()) {
        if (block.type === 'text') { result.content.push({ type: 'text', text: block.text }); }
        else { result.content.push({ type: 'tool_use', id: block.id, name: block.name,
          input: block.json ? this.parseSseJson(block.json) : block.input }); }
      }
      streamCompleted = true;
      return result;
    } finally {
      if (!streamCompleted) {
        await reader?.cancel().catch(() => undefined);
        controller.abort();
      }
      reader?.releaseLock();
      clearTimeout(timeout);
    }
  }

  /**
   * Chat with native tool calling support.
   */
  async chatWithTools(
    messages: LLMMessage[],
    options: LLMToolCallOptions,
  ): Promise<LLMToolCallResponse> {
    const model = options?.model ?? this.configuredModel;
    const converted = this.convertMessagesForTools(messages);

    // Convert LLMTool[] to VibeProxy tools format
    const tools: VibeProxyMessagesRequest["tools"] = options.tools.map(
      (tool: LLMTool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }),
    );
    const toolChoice = this.buildToolChoice(options.toolChoice);

    const requestBody: VibeProxyMessagesRequest = {
      model,
      max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
      messages: converted.messages,
      tools: options.toolChoice !== "none" ? tools : undefined,
      tool_choice: options.toolChoice !== "none" ? toolChoice : undefined,
    };

    const combinedSystem = [options?.systemPrompt, converted.systemPrompt]
      .filter((part): part is string => Boolean(part))
      .join("\n\n");
    if (combinedSystem) {
      requestBody.system = combinedSystem;
    }
    if (options?.temperature !== undefined) {
      requestBody.temperature = options.temperature;
    }
    if (options?.stop) {
      requestBody.stop_sequences = options.stop;
    }
    this.applyReasoningEffort(requestBody, options);

    const response = options.onTextDelta
      ? await this.requestToolStream(requestBody, options)
      : await this.request<VibeProxyMessagesResponse>(
      "/v1/messages",
      requestBody,
      {
        ...this.buildExecutionHeaders(options?.execution),
        ...this.buildTraceHeaders(options),
      },
      options.signal,
    );
    const textContent = this.extractTextContent(response);
    const toolCalls = this.extractToolCalls(response);

    return {
      content: textContent,
      usage: messagesUsage(response),
      model: response.model,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      stopReason: response.stop_reason,
    };
  }
}

/**
 * Create VibeProxy LLM adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(config?: VibeProxyLLMConfig): VibeProxyLLM {
  return new VibeProxyLLM(config);
}

// Default export for direct import
export default createAdapter;
