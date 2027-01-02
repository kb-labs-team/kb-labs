/**
 * @module @kb-labs/core-platform/wrappers/analytics-llm
 * AnalyticsLLM - ILLM wrapper that tracks usage to analytics.
 */

import type {
  ILLM,
  LLMOptions,
  LLMResponse,
  LLMMessage,
  LLMToolCallOptions,
  LLMToolCallResponse,
  LLMProtocolCapabilities,
  LLMCapabilityOptions,
} from '../adapters/llm.js';
import type { IAnalytics } from '../adapters/analytics.js';
import { priceLLMUsage, type UsagePricingConfig } from '../usage-pricing.js';

/**
 * Terminal usage payload emitted by streaming LLM adapters when available.
 */
export type LLMStreamUsage = LLMResponse['usage'] & {
  model?: string;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  costUsd?: number | string;
};

type StreamUsageCallback = (usage: LLMStreamUsage) => void;

type StreamOptionsWithUsage = LLMOptions & {
  onUsage?: StreamUsageCallback;
  metadata?: LLMOptions['metadata'] & {
    onUsage?: StreamUsageCallback;
  };
};

const STREAM_COST_USD_RE = /^\d+(?:\.\d{1,15})?$/;

function resolveStreamOnUsage(options?: LLMOptions): StreamUsageCallback | undefined {
  if (options && 'onUsage' in options) {
    const candidate = (options as { onUsage?: unknown }).onUsage;
    if (typeof candidate === 'function') {
      return candidate as StreamUsageCallback;
    }
  }
  const metadata = options?.metadata;
  if (metadata && typeof metadata === 'object' && 'onUsage' in metadata) {
    const candidate = (metadata as { onUsage?: unknown }).onUsage;
    if (typeof candidate === 'function') {
      return candidate as StreamUsageCallback;
    }
  }
  return undefined;
}

function parseStreamCostUsd(raw: number | string | undefined): {
  costUsdNumber?: number;
  providerCostUsd?: string;
} {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!STREAM_COST_USD_RE.test(trimmed)) {
      return {};
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return {};
    }
    return { costUsdNumber: parsed, providerCostUsd: trimmed };
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return { costUsdNumber: raw };
  }
  return {};
}

/**
 * ILLM wrapper that tracks all LLM calls to analytics.
 *
 * Features:
 * - Tracks every LLM completion with token usage
 * - Records model, prompt/completion tokens, timestamps
 * - Transparent (implements ILLM interface)
 * - Automatically calculates cost estimates
 *
 * Tracked metrics:
 * - llm.completion.started
 * - llm.completion.completed (with usage, duration, model)
 * - llm.completion.error (with error details)
 *
 * @example
 * ```typescript
 * const trackedLLM = new AnalyticsLLM(realLLM, analytics);
 *
 * // Automatically tracked
 * const response = await trackedLLM.complete('Hello');
 * // → Tracks: model, tokens, duration
 * ```
 */
export class AnalyticsLLM implements ILLM {
  constructor(
    private realLLM: ILLM,
    private analytics: IAnalytics,
    private pricing?: UsagePricingConfig
  ) {}

  get hasQueuedBroker(): boolean {
    return (this.realLLM as { hasQueuedBroker?: boolean }).hasQueuedBroker === true;
  }

  get model(): string | undefined {
    const inner = this.realLLM as { model?: unknown; getModel?: () => unknown };
    if (typeof inner.model === 'string' && inner.model.trim()) {
      return inner.model;
    }
    if (typeof inner.getModel === 'function') {
      const m = inner.getModel();
      if (typeof m === 'string' && m.trim()) {
        return m;
      }
    }
    return undefined;
  }

  async getProtocolCapabilities(options?: LLMCapabilityOptions): Promise<LLMProtocolCapabilities> {
    if (!this.realLLM.getProtocolCapabilities) {
      return {
        cache: { supported: false },
        stream: { supported: true },
      };
    }
    return this.realLLM.getProtocolCapabilities(options);
  }

  /**
   * Generate a completion with analytics tracking.
   */
  async complete(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    const startTime = Date.now();
    const requestId = generateRequestId();

    // Extract routing metadata (set by LLMRouter)
    const metadata = options?.metadata;

    // Track start
    await this.analytics.track('llm.completion.started', {
      requestId,
      usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
      provider: metadata?.provider,
      model: options?.model,
      cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
      cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
      streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
      streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
      streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
      promptLength: prompt.length,
      maxTokens: options?.maxTokens,
      temperature: options?.temperature,
    });

    try {
      // Execute real LLM call
      const response = await this.realLLM.complete(prompt, options);
      await this.trackCacheOutcome(requestId, metadata, response);

      // Calculate duration
      const durationMs = Date.now() - startTime;

      // Track completion
      const usageMetrics = buildUsageAnalytics(response, this.pricing);
      await this.analytics.track('llm.completion.completed', {
        requestId,
        usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
        provider: metadata?.provider,
        model: response.model,
        cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
        cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
        streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
        streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
        streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
        ...usageMetrics,
        durationMs,
      });

      return response;
    } catch (error) {
      // Track error
      await this.analytics.track('llm.completion.error', {
        requestId,
        usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
        provider: metadata?.provider,
        cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
        cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
        streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
        streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
        streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      });

      throw error;
    }
  }

  /**
   * Stream a completion.
   * Note: Streaming is harder to track token-by-token, so we track start/end only.
   */
  async *stream(prompt: string, options?: LLMOptions): AsyncIterable<string> {
    const startTime = Date.now();
    const requestId = generateRequestId();

    // Extract routing metadata (set by LLMRouter)
    const metadata = options?.metadata;

    await this.analytics.track('llm.stream.started', {
      requestId,
      usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
      provider: metadata?.provider,
      model: options?.model,
      cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
      cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
      streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
      streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
      streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
      promptLength: prompt.length,
    });

    try {
      let totalChunks = 0;
      let totalLength = 0;
      let capturedUsage: LLMStreamUsage | undefined;

      const callerOnUsage = resolveStreamOnUsage(options);
      const onUsage: StreamUsageCallback = (usage) => {
        capturedUsage = usage;
        callerOnUsage?.(usage);
      };
      const streamOptions: StreamOptionsWithUsage = {
        ...(options ?? {}),
        onUsage,
        ...(options?.metadata
          ? { metadata: { ...options.metadata, onUsage } }
          : {}),
      };

      for await (const chunk of this.realLLM.stream(prompt, streamOptions)) {
        totalChunks++;
        totalLength += chunk.length;
        yield chunk;
      }

      if (capturedUsage) {
        const { costUsdNumber, providerCostUsd } = parseStreamCostUsd(capturedUsage.costUsd);
        const resolvedModel = capturedUsage.model ?? options?.model;
        const syntheticResponse: LLMResponse = {
          ...(costUsdNumber !== undefined ? { costUsd: costUsdNumber } : {}),
          content: '',
          model: resolvedModel ?? '',
          usage: {
            promptTokens: capturedUsage.promptTokens,
            completionTokens: capturedUsage.completionTokens,
            ...(capturedUsage.cacheReadTokens !== undefined
              ? { cacheReadTokens: capturedUsage.cacheReadTokens }
              : {}),
            ...(capturedUsage.cacheWriteTokens !== undefined
              ? { cacheWriteTokens: capturedUsage.cacheWriteTokens }
              : {}),
            ...(capturedUsage.billablePromptTokens !== undefined
              ? { billablePromptTokens: capturedUsage.billablePromptTokens }
              : {}),
            ...(capturedUsage.providerUsage !== undefined
              ? { providerUsage: capturedUsage.providerUsage }
              : {}),
          },
        };
        await this.trackCacheOutcome(requestId, metadata, syntheticResponse);
        const usageMetrics = buildUsageAnalytics(syntheticResponse, this.pricing);
        await this.analytics.track('llm.stream.completed', {
          requestId,
          usageCategory: metadata?.usageCategory,
          runId: metadata?.runId,
          sessionId: metadata?.sessionId,
          tier: metadata?.tier,
          provider: metadata?.provider,
          model: resolvedModel,
          cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
          cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
          streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
          streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
          streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
          ...usageMetrics,
          ...(capturedUsage.cacheWrite5mTokens !== undefined
            ? { cacheWrite5mTokens: capturedUsage.cacheWrite5mTokens }
            : {}),
          ...(capturedUsage.cacheWrite1hTokens !== undefined
            ? { cacheWrite1hTokens: capturedUsage.cacheWrite1hTokens }
            : {}),
          ...(capturedUsage.reasoningTokens !== undefined
            ? { reasoningTokens: capturedUsage.reasoningTokens }
            : {}),
          ...(providerCostUsd !== undefined ? { providerCostUsd } : {}),
          durationMs: Date.now() - startTime,
          totalChunks,
          totalLength,
        });
      } else {
        await this.analytics.track('llm.stream.completed', {
          requestId,
          pricedCount: 0,
          pricingSource: 'unknown',
          usageCategory: metadata?.usageCategory,
          runId: metadata?.runId,
          sessionId: metadata?.sessionId,
          tier: metadata?.tier,
          provider: metadata?.provider,
          model: options?.model,
          cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
          cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
          streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
          streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
          streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
          durationMs: Date.now() - startTime,
          totalChunks,
          totalLength,
        });
      }
    } catch (error) {
      await this.analytics.track('llm.stream.error', {
        requestId,
        usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
        provider: metadata?.provider,
        cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
        cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
        streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
        streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
        streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      });

      throw error;
    }
  }

  /**
   * Chat with native tool calling support (optional).
   * Proxies to underlying LLM if it supports chatWithTools.
   */
  async chatWithTools(
    messages: LLMMessage[],
    options: LLMToolCallOptions
  ): Promise<LLMToolCallResponse> {
    // Check if underlying LLM supports chatWithTools
    if (!this.realLLM.chatWithTools) {
      throw new Error('Underlying LLM does not support chatWithTools');
    }

    const startTime = Date.now();
    const requestId = generateRequestId();

    // Extract routing metadata (set by LLMRouter)
    const metadata = options?.metadata;

    // Track start
    await this.analytics.track('llm.chatWithTools.started', {
      requestId,
      usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
      provider: metadata?.provider,
      model: options?.model,
      cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
      cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
      streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
      streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
      streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
      messageCount: messages.length,
      toolCount: options.tools?.length ?? 0,
      toolChoice: options.toolChoice,
      maxTokens: options?.maxTokens,
      temperature: options?.temperature,
    });

    try {
      // Execute real LLM call with tools
      const response = await this.realLLM.chatWithTools(messages, options);
      await this.trackCacheOutcome(requestId, metadata, response);

      // Calculate duration
      const durationMs = Date.now() - startTime;

      // Track completion
      const usageMetrics = buildUsageAnalytics(response, this.pricing);
      await this.analytics.track('llm.chatWithTools.completed', {
        requestId,
        usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
        provider: metadata?.provider,
        model: response.model,
        cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
        cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
        streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
        streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
        streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
        ...usageMetrics,
        toolCallCount: response.toolCalls?.length ?? 0,
        toolNames: response.toolCalls?.map((tc) => tc.name) ?? [],
        durationMs,
      });

      return response;
    } catch (error) {
      // Track error
      await this.analytics.track('llm.chatWithTools.error', {
        requestId,
        usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
        provider: metadata?.provider,
        cacheRequestedMode: metadata?.cacheDecisionTrace?.cacheRequestedMode,
        cacheAppliedMode: metadata?.cacheDecisionTrace?.cacheAppliedMode,
        streamRequestedMode: metadata?.cacheDecisionTrace?.streamRequestedMode,
        streamAppliedMode: metadata?.cacheDecisionTrace?.streamAppliedMode,
        streamFallback: metadata?.cacheDecisionTrace?.streamFallback,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
      });

      throw error;
    }
  }

  private async trackCacheOutcome(
    requestId: string,
    metadata: LLMOptions['metadata'],
    response: LLMResponse
  ): Promise<void> {
    const trace = metadata?.cacheDecisionTrace;
    if (!trace) {
      return;
    }

    const cacheReadTokens = response.usage.cacheReadTokens ?? 0;
    const cacheWriteTokens = response.usage.cacheWriteTokens ?? 0;
    const basePayload = {
      requestId,
      usageCategory: metadata?.usageCategory,
        runId: metadata?.runId,
        sessionId: metadata?.sessionId,
        tier: metadata?.tier,
      provider: metadata?.provider,
      cacheRequestedMode: trace.cacheRequestedMode,
      cacheAppliedMode: trace.cacheAppliedMode,
      cacheSupported: trace.cacheSupported,
      cacheReadTokens,
      cacheWriteTokens,
      promptTokens: response.usage.promptTokens,
      completionTokens: response.usage.completionTokens,
      model: response.model,
    };

    if (trace.cacheAppliedMode === 'bypass' || trace.cacheRequestedMode === 'bypass') {
      await this.analytics.track('llm.cache.bypass', {
        ...basePayload,
        reason: trace.reason ?? 'CACHE_BYPASSED',
      });
      return;
    }

    if (cacheReadTokens > 0) {
      await this.analytics.track('llm.cache.hit', basePayload);
      return;
    }

    await this.analytics.track('llm.cache.miss', {
      ...basePayload,
      reason: trace.reason ?? 'NO_CACHE_READ_TOKENS',
    });
  }
}

/**
 * Generate unique request ID for tracking
 */
function generateRequestId(): string {
  return `llm-${Date.now()}-${Math.random().toString(36).substring(7)}`;
}

/**
 * Estimate cost based on model and token usage.
 * Prices as of 2025-01 (USD per 1M tokens).
 *
 * Note: OpenAI API returns versioned snapshot names (e.g., 'gpt-4o-mini-2024-07-18')
 * even when using aliases (e.g., 'gpt-4o-mini'). We match by prefix using longest-first
 * sorting to ensure specific models match before generic ones.
 *
 * See ADR-0041 for details: docs/adr/0041-llm-cost-calculation-fix.md
 */
export function buildUsageAnalytics(response: LLMResponse, pricing?: UsagePricingConfig): {
  promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number;
  providerCachedInputTokens: number | null; cacheWriteTokens: number; billablePromptTokens: number; billableTotalTokens: number;
  estimatedSavedPromptTokens: number; pricedCount: 0 | 1; pricedCostUsd?: number;
  pricingSource: import('../usage-pricing.js').PricingSource; estimatedCost?: number;
  estimatedUncachedCost?: number; estimatedCacheSavingsUsd?: number;
} {
  const promptTokens = response.usage.promptTokens;
  const completionTokens = response.usage.completionTokens;
  const cacheReadTokens = response.usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = response.usage.cacheWriteTokens ?? 0;
  const billablePromptTokens =
    response.usage.billablePromptTokens ?? Math.max(promptTokens - cacheReadTokens, 0);
  const totalTokens = promptTokens + completionTokens;
  const billableTotalTokens = billablePromptTokens + completionTokens;
  const usage = { promptTokens, completionTokens, totalTokens, cacheReadTokens, providerCachedInputTokens: response.usage.cacheReadTokens ?? null, cacheWriteTokens,
    billablePromptTokens, billableTotalTokens, estimatedSavedPromptTokens: Math.max(promptTokens - billablePromptTokens, 0) };
  const priced = priceLLMUsage({
    model: response.model, costUsd: response.costUsd, inputTokens: promptTokens,
    cachedInputTokens: cacheReadTokens, outputTokens: completionTokens,
  }, pricing);
  return priced.pricedCount
    ? { ...usage, ...priced, estimatedCost: priced.pricedCostUsd }
    : { ...usage, ...priced };
}
