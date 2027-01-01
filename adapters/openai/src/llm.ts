/**
 * @module @kb-labs/adapters-openai/llm
 * OpenAI implementation of ILLM interface.
 */

import OpenAI from "openai";
import { AdapterCredentialsMissingError } from "@kb-labs/sdk";
import { DEFAULT_OPENAI_MODEL } from "./openai-defaults.js";
import {
  annotateUpstreamError as annotateError,
  asNonNegativeFiniteNumber,
  extractCostUsd,
} from "./openai-utils.js";
export { manifest } from "./manifest.js";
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
} from "@kb-labs/sdk/adapters";

/**
 * Configuration for OpenAI LLM adapter.
 */
export interface OpenAILLMConfig {
  /** Enable only for models that accept OpenAI reasoning effort. */
  reasoningEffortSupported?: boolean;
  /** OpenAI API key (defaults to OPENAI_API_KEY env var) */
  apiKey?: string;
  /** Base URL for API (optional, for proxies or Azure) */
  baseURL?: string;
  /** Default model to use (matches configSchema field name) */
  model?: string;
  /** Default sampling temperature when caller does not specify. */
  temperature?: number;
  /** Default max output tokens alias matching manifest configSchema. */
  maxTokens?: number;
  /** Organization ID (optional) */
  organization?: string;
  /** Default max output tokens when caller does not specify. Overrides the API default (4096). */
  defaultMaxTokens?: number;
}

/** Default max output tokens — avoids hitting the 4096 API default mid-response. */
const DEFAULT_MAX_TOKENS = 16_384;

/**
 * Usage payload reported by streaming OpenAI completions when terminal usage arrives.
 */
export interface OpenAIStreamUsage {
  model?: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  costUsd?: string;
  providerUsage?: Record<string, unknown>;
}

interface OpenAIExtendedUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_creation_tokens?: number;
    cache_creation_5m_tokens?: number;
    cache_creation_1h_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
  cache_creation_5m_tokens?: number;
  cache_creation_1h_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  cost?: string | number;
  cost_usd?: string | number;
  costUsd?: string | number;
}

type OpenAIStreamUsageCallback = (usage: OpenAIStreamUsage) => void;

function extractOpenAIUsage(rawUsage: unknown, rootCostRaw?: unknown): {
  usage: LLMResponse["usage"];
  costUsdNumber?: number;
  costUsdString?: string;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
} {
  const extended = (rawUsage && typeof rawUsage === "object"
    ? rawUsage
    : undefined) as OpenAIExtendedUsage | undefined;
  const promptTokens = extended?.prompt_tokens ?? 0;
  const completionTokens = extended?.completion_tokens ?? 0;
  const cacheReadTokens = asNonNegativeFiniteNumber(extended?.prompt_tokens_details?.cached_tokens);
  const cacheWrite5mTokens =
    asNonNegativeFiniteNumber(extended?.cache_creation_5m_tokens) ??
    asNonNegativeFiniteNumber(extended?.prompt_tokens_details?.cache_creation_5m_tokens) ??
    asNonNegativeFiniteNumber(extended?.cache_creation?.ephemeral_5m_input_tokens);
  const cacheWrite1hTokens =
    asNonNegativeFiniteNumber(extended?.cache_creation_1h_tokens) ??
    asNonNegativeFiniteNumber(extended?.prompt_tokens_details?.cache_creation_1h_tokens) ??
    asNonNegativeFiniteNumber(extended?.cache_creation?.ephemeral_1h_input_tokens);
  const cacheWriteTokens =
    cacheWrite5mTokens !== undefined || cacheWrite1hTokens !== undefined
      ? (cacheWrite5mTokens ?? 0) + (cacheWrite1hTokens ?? 0)
      : asNonNegativeFiniteNumber(extended?.prompt_tokens_details?.cache_creation_tokens);
  const reasoningTokens = asNonNegativeFiniteNumber(extended?.completion_tokens_details?.reasoning_tokens);
  const { costUsdString, costUsdNumber } = extractCostUsd(
    extended?.cost_usd ?? extended?.costUsd ?? extended?.cost ?? rootCostRaw,
  );

  const providerUsage: Record<string, unknown> | undefined = rawUsage && typeof rawUsage === "object"
    ? {
        ...(rawUsage as Record<string, unknown>),
        ...(cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens } : {}),
        ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(costUsdString !== undefined ? { costUsd: costUsdString } : {}),
      }
    : undefined;

  return {
    usage: {
      promptTokens,
      completionTokens,
      cacheReadTokens,
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      providerUsage,
    },
    costUsdNumber,
    costUsdString,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    reasoningTokens,
  };
}

function resolveOnUsage(options?: LLMOptions): OpenAIStreamUsageCallback | undefined {
  if (options && "onUsage" in options) {
    const candidate = (options as { onUsage?: unknown }).onUsage;
    if (typeof candidate === "function") {
      return candidate as OpenAIStreamUsageCallback;
    }
  }
  const metadata = options?.metadata;
  if (metadata && typeof metadata === "object" && "onUsage" in metadata) {
    const candidate = (metadata as { onUsage?: unknown }).onUsage;
    if (typeof candidate === "function") {
      return candidate as OpenAIStreamUsageCallback;
    }
  }
  return undefined;
}

function annotateUpstreamError(error: unknown, postWrite = false): unknown {
  return annotateError(error, postWrite).error;
}

/**
 * OpenAI implementation of ILLM interface.
 */
export class OpenAILLM implements ILLM {
  private client: OpenAI;
  private model: string;
  private defaultTemperature: number | undefined;
  private defaultMaxTokens: number;
  private hasApiKey: boolean;
  private reasoningEffortSupported: boolean;

  constructor(config: OpenAILLMConfig = {}) {
    const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY;
    const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
    this.hasApiKey = trimmedKey.length > 0;
    this.reasoningEffortSupported = config.reasoningEffortSupported === true;
    this.client = new OpenAI({
      apiKey: trimmedKey || "missing-openai-api-key",
      baseURL: config.baseURL,
      organization: config.organization,
      // ResourceBroker is the sole retry owner (ADR-0075 Rev 10).
      maxRetries: 0,
    });
    this.model = config.model ?? DEFAULT_OPENAI_MODEL;
    this.defaultTemperature = config.temperature;
    this.defaultMaxTokens = config.defaultMaxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  private assertCredentials(): void {
    if (!this.hasApiKey) {
      throw new AdapterCredentialsMissingError(
        "llm",
        "OPENAI_API_KEY",
        "platform.adapterOptions.llm.apiKey",
      );
    }
  }

  getProtocolCapabilities(options?: LLMCapabilityOptions): LLMProtocolCapabilities {
    return {
      cache: {
        supported: true,
        protocol: "auto_prefix",
        scopes: ["prefix", "segments"],
      },
      stream: {
        supported: true,
      },
      reasoningEfforts: this.reasoningEffortSupported && (!options?.model || options.model === this.model) ? ['low', 'medium', 'high'] : [],
    };
  }

  private buildCacheRequestPatch(options?: LLMOptions): Record<string, unknown> {
    const cache = options?.execution?.cache;
    if (!cache) {
      return {};
    }

    const patch: Record<string, unknown> = {
      metadata: {
        kb_cache_mode: cache.mode ?? "prefer",
        kb_cache_scope: cache.scope ?? "prefix",
      },
    };

    if (typeof cache.ttlSec === "number") {
      (patch.metadata as Record<string, unknown>).kb_cache_ttl_sec = String(
        cache.ttlSec,
      );
    }

    if (cache.key) {
      // Best-effort hint: supported by newer OpenAI prompt caching stacks.
      patch.prompt_cache_key = cache.key;
      (patch.metadata as Record<string, unknown>).kb_cache_key = cache.key;
    }

    return patch;
  }

  private reasoningPatch(options?: LLMOptions): { reasoning_effort?: 'low' | 'medium' | 'high' } {
    if (!options?.reasoningEffort) { return {}; }
    if (!this.getProtocolCapabilities({ model: options.model }).reasoningEfforts?.includes(options.reasoningEffort)) {
      throw new Error('Configured OpenAI model does not support reasoning effort');
    }
    return { reasoning_effort: options.reasoningEffort };
  }

  async complete(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    this.assertCredentials();
    const model = options?.model ?? this.model;
    const messages: OpenAI.ChatCompletionMessageParam[] = [];

    // Add system prompt if provided
    if (options?.systemPrompt) {
      messages.push({ role: "system", content: options.systemPrompt });
    }

    // Add user prompt
    messages.push({ role: "user", content: prompt });

    let response: OpenAI.ChatCompletion;
    try {
      response = await this.client.chat.completions.create({
        model,
        messages,
        ...this.reasoningPatch(options),
        temperature: options?.temperature ?? this.defaultTemperature,
        max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
        stop: options?.stop,
        ...(this.buildCacheRequestPatch(options) as Record<string, unknown>),
      }, { signal: options?.signal });
    } catch (error) {
      throw annotateUpstreamError(error);
    }

    const choice = response.choices[0];
    const content = choice?.message?.content ?? "";
    const rootCost = (response as unknown as { cost_usd?: unknown; costUsd?: unknown; cost?: unknown });
    const extracted = extractOpenAIUsage(
      response.usage,
      rootCost.cost_usd ?? rootCost.costUsd ?? rootCost.cost,
    );

    return {
      ...(extracted.costUsdNumber !== undefined ? { costUsd: extracted.costUsdNumber } : {}),
      content,
      usage: extracted.usage,
      model: response.model,
    };
  }

  async *stream(prompt: string, options?: LLMOptions): AsyncIterable<string> {
    this.assertCredentials();
    const model = options?.model ?? this.model;
    const messages: OpenAI.ChatCompletionMessageParam[] = [];

    // Add system prompt if provided
    if (options?.systemPrompt) {
      messages.push({ role: "system", content: options.systemPrompt });
    }

    // Add user prompt
    messages.push({ role: "user", content: prompt });

    const onUsage = resolveOnUsage(options);
    let hasYielded = false;
    let lastModel: string | undefined;
    let terminalUsage: unknown;
    let terminalRootCost: unknown;

    try {
      const stream = await this.client.chat.completions.create({
        model,
        messages,
        ...this.reasoningPatch(options),
        temperature: options?.temperature ?? this.defaultTemperature,
        max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
        stop: options?.stop,
        stream: true,
        stream_options: { include_usage: true },
        ...(this.buildCacheRequestPatch(options) as Record<string, unknown>),
      }, { signal: options?.signal });

      for await (const chunk of stream) {
        if (chunk.model) {
          lastModel = chunk.model;
        }
        if (chunk.usage) {
          terminalUsage = chunk.usage;
          const root = chunk as unknown as { cost_usd?: unknown; costUsd?: unknown; cost?: unknown };
          terminalRootCost = root.cost_usd ?? root.costUsd ?? root.cost;
        }
        const content = chunk.choices[0]?.delta?.content;
        if (content) {
          hasYielded = true;
          yield content;
        }
      }
    } catch (error) {
      throw annotateUpstreamError(error, hasYielded);
    }

    if (terminalUsage !== undefined && onUsage) {
      const extracted = extractOpenAIUsage(terminalUsage, terminalRootCost);
      onUsage({
        model: lastModel ?? model,
        promptTokens: extracted.usage.promptTokens,
        completionTokens: extracted.usage.completionTokens,
        ...(extracted.usage.cacheReadTokens !== undefined ? { cacheReadTokens: extracted.usage.cacheReadTokens } : {}),
        ...(extracted.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: extracted.usage.cacheWriteTokens } : {}),
        ...(extracted.cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens: extracted.cacheWrite5mTokens } : {}),
        ...(extracted.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: extracted.cacheWrite1hTokens } : {}),
        ...(extracted.reasoningTokens !== undefined ? { reasoningTokens: extracted.reasoningTokens } : {}),
        ...(extracted.costUsdString !== undefined ? { costUsd: extracted.costUsdString } : {}),
        ...(extracted.usage.providerUsage !== undefined ? { providerUsage: extracted.usage.providerUsage } : {}),
      });
    }
  }

  /**
   * Chat with native tool calling support.
   * Uses OpenAI's native function calling API.
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- Complex due to OpenAI API format conversion (messages, tools, tool_choice)
  async chatWithTools(
    messages: LLMMessage[],
    options: LLMToolCallOptions,
  ): Promise<LLMToolCallResponse> {
    this.assertCredentials();
    const model = options?.model ?? this.model;

    // Convert LLMMessage[] to OpenAI format
    const openaiMessages: OpenAI.ChatCompletionMessageParam[] = messages.map(
      (msg) => {
        if (msg.role === "tool") {
          return {
            role: "tool" as const,
            content: msg.content,
            tool_call_id: msg.toolCallId || "",
          };
        }
        if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
          // Assistant message with tool calls
          return {
            role: "assistant" as const,
            content: msg.content || null,
            tool_calls: msg.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function" as const,
              function: {
                name: tc.name,
                arguments: typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input),
              },
            })),
          };
        }
        return {
          role: msg.role as "system" | "user" | "assistant",
          content: msg.content,
        };
      },
    );

    // Convert LLMTool[] to OpenAI tools format
    const tools: OpenAI.ChatCompletionTool[] = (options.tools ?? []).map(
      (tool: LLMTool) => ({
        type: "function" as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }),
    );

    // Convert tool choice
    let tool_choice: OpenAI.ChatCompletionToolChoiceOption | undefined;
    if (options.toolChoice === "auto") {
      tool_choice = "auto";
    } else if (options.toolChoice === "required") {
      tool_choice = "required";
    } else if (options.toolChoice === "none") {
      tool_choice = "none";
    } else if (options.toolChoice && typeof options.toolChoice === "object") {
      tool_choice = {
        type: "function",
        function: { name: options.toolChoice.function.name },
      };
    }

    // Call OpenAI API
    let response: OpenAI.ChatCompletion;
    try {
      response = await this.client.chat.completions.create({
        model,
        messages: openaiMessages,
        ...this.reasoningPatch(options),
        ...(tools.length > 0 ? { tools, tool_choice } : {}),
        temperature: options?.temperature ?? this.defaultTemperature,
        max_tokens: options?.maxTokens ?? this.defaultMaxTokens,
        stop: options?.stop,
        ...(this.buildCacheRequestPatch(options) as Record<string, unknown>),
      }, { signal: options?.signal });
    } catch (error) {
      throw annotateUpstreamError(error);
    }

    const choice = response.choices[0];
    const content = choice?.message?.content ?? "";

    // Extract tool calls if any
    const toolCalls: LLMToolCall[] = [];
    if (choice?.message?.tool_calls) {
      for (const tc of choice.message.tool_calls) {
        if (!('function' in tc)) {
          continue;
        }
        try {
          const input: unknown = JSON.parse(tc.function.arguments);
          toolCalls.push({
            id: tc.id,
            name: tc.function.name,
            input,
          });
        } catch {
          // Malformed tool-call arguments from provider — skip cleanly without stderr noise.
        }
      }
    }

    // Map OpenAI finish_reason to normalized stopReason
    const finishReason = choice?.finish_reason;
    const stopReason = finishReason === 'stop' ? 'end_turn'
      : finishReason === 'tool_calls' ? 'tool_use'
      : finishReason === 'length' ? 'max_tokens'
      : finishReason ?? undefined;

    const rootCost = (response as unknown as { cost_usd?: unknown; costUsd?: unknown; cost?: unknown });
    const extracted = extractOpenAIUsage(
      response.usage,
      rootCost.cost_usd ?? rootCost.costUsd ?? rootCost.cost,
    );

    return {
      ...(extracted.costUsdNumber !== undefined ? { costUsd: extracted.costUsdNumber } : {}),
      content,
      usage: extracted.usage,
      model: response.model,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      stopReason,
    };
  }
}

/**
 * Create OpenAI LLM adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(config?: OpenAILLMConfig): OpenAILLM {
  return new OpenAILLM(config);
}

// Default export for direct import
export default createAdapter;
