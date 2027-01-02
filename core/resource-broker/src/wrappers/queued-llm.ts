/**
 * @module @kb-labs/core-resource-broker/wrappers/queued-llm
 * QueuedLLM - ILLM wrapper that routes requests through ResourceBroker.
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
} from '@kb-labs/core-platform';
import type { IResourceBroker, ResourcePriority } from '../types.js';
import { estimateTokens } from '../rate-limit/presets.js';

/**
 * Pre-I/O callback invoked after acquiring the broker permit and strictly
 * before starting an upstream provider attempt (1-indexed attempt number).
 */
export type BeforeUpstreamAttempt = (attempt: number) => Promise<void>;

/**
 * Extended LLM options with priority and optional quota dispatch fence.
 */
export interface QueuedLLMOptions extends LLMOptions {
  /** Request priority (default: 'normal') */
  priority?: ResourcePriority;
  /** Pre-attempt hook invoked after acquiring the broker permit and before upstream I/O. */
  beforeUpstreamAttempt?: BeforeUpstreamAttempt;
  /** When true, only retry errors confirmed to have zero upstream billing liability. */
  requireZeroLiabilityForRetry?: boolean;
}

/**
 * Extended tool-call options with optional quota dispatch fence.
 */
export interface QueuedLLMToolCallOptions extends LLMToolCallOptions {
  /** Pre-attempt hook invoked after acquiring the broker permit and before upstream I/O. */
  beforeUpstreamAttempt?: BeforeUpstreamAttempt;
}

function resolveBeforeUpstreamAttempt(
  options?: QueuedLLMOptions | QueuedLLMToolCallOptions
): BeforeUpstreamAttempt | undefined {
  if (typeof options?.beforeUpstreamAttempt === 'function') {
    return options.beforeUpstreamAttempt;
  }
  const metadata = options?.metadata;
  if (metadata && typeof metadata === 'object' && 'beforeUpstreamAttempt' in metadata) {
    const candidate = (metadata as { beforeUpstreamAttempt?: unknown }).beforeUpstreamAttempt;
    if (typeof candidate === 'function') {
      return candidate as BeforeUpstreamAttempt;
    }
  }
  return undefined;
}

/**
 * ILLM wrapper that routes requests through ResourceBroker.
 *
 * Features:
 * - Transparent integration (implements ILLM interface)
 * - Automatic token estimation for rate limiting
 * - Priority support for different use cases
 * - Retry and rate limiting handled by broker
 *
 * Note: stream() bypasses the queue for real-time UX.
 *
 * @example
 * ```typescript
 * const queuedLLM = new QueuedLLM(broker, realLLM);
 *
 * // Normal request (goes through queue)
 * const response = await queuedLLM.complete(prompt);
 *
 * // High priority request
 * const response = await queuedLLM.complete(prompt, { priority: 'high' });
 *
 * // Stream (bypasses queue for real-time)
 * for await (const chunk of queuedLLM.stream(prompt)) {
 *   process.stdout.write(chunk);
 * }
 * ```
 */
export class QueuedLLM implements ILLM {
  readonly hasQueuedBroker = true as const;

  constructor(
    private broker: IResourceBroker,
    private realLLM: ILLM
  ) {}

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

  private resolveResource(options?: LLMOptions): string {
    // Use resource from metadata if provided (set by LLMRouter), fallback to 'llm'
    const routedResource = options?.metadata?.resource;
    return !routedResource || routedResource === 'llm:default' ? 'llm' : routedResource;
  }

  /**
   * Generate a completion through the queue.
   *
   * @param prompt - Text prompt
   * @param options - Optional generation options with priority
   * @returns LLM response
   * @throws Error if request fails after all retries
   */
  async complete(prompt: string, options?: QueuedLLMOptions): Promise<LLMResponse> {
    const priority: ResourcePriority = options?.priority ?? 'normal';
    const estimatedTokens = estimateTokens(prompt);
    const resource = this.resolveResource(options);
    const beforeUpstreamAttempt = resolveBeforeUpstreamAttempt(options);
    const requireZeroLiabilityForRetry =
      options?.requireZeroLiabilityForRetry === true || Boolean(beforeUpstreamAttempt);

    const response = await this.broker.enqueue<LLMResponse>({
      resource,
      operation: 'complete',
      args: [prompt, options],
      priority,
      estimatedTokens,
      ...(beforeUpstreamAttempt ? { beforeUpstreamAttempt } : {}),
      ...(requireZeroLiabilityForRetry ? { requireZeroLiabilityForRetry } : {}),
    });

    if (!response.success) {
      throw response.error ?? new Error('LLM request failed');
    }

    return response.data!;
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
   * Stream a completion guarded by broker rate-limit admission (`tryAcquire`).
   *
   * Acquires a permit before starting the underlying stream and holds it until
   * iteration completes, errors, or is terminated early (`return()` / `break`),
   * releasing idempotently in `finally`.
   *
   * @param prompt - Text prompt
   * @param options - Optional generation options
   * @returns Async iterable of text chunks
   */
  async *stream(prompt: string, options?: QueuedLLMOptions): AsyncIterable<string> {
    const resource = this.resolveResource(options);
    const estimatedTokens = estimateTokens(prompt);
    const beforeUpstreamAttempt = resolveBeforeUpstreamAttempt(options);
    const permit = await this.broker.tryAcquire(resource, { tokens: estimatedTokens });

    if (!permit.allowed) {
      throw new Error(`Rate limit exceeded for resource '${resource}'`);
    }

    let released = false;
    const releaseOnce = async (): Promise<void> => {
      if (released) {return;}
      released = true;
      await permit.release();
    };

    try {
      if (beforeUpstreamAttempt) {
        await beforeUpstreamAttempt(1);
      }
      for await (const chunk of this.realLLM.stream(prompt, options)) {
        yield chunk;
      }
    } finally {
      await releaseOnce();
    }
  }

  /**
   * Chat with native tool calling support, guarded by broker rate-limit
   * admission (`tryAcquire`).
   */
  async chatWithTools(
    messages: LLMMessage[],
    options: QueuedLLMToolCallOptions
  ): Promise<LLMToolCallResponse> {
    // Check if underlying LLM supports chatWithTools
    if (!this.realLLM.chatWithTools) {
      throw new Error('Underlying LLM does not support chatWithTools');
    }

    const resource = this.resolveResource(options);
    const beforeUpstreamAttempt = resolveBeforeUpstreamAttempt(options);
    const estimatedTokens = estimateTokens(
      messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n')
    );
    const permit = await this.broker.tryAcquire(resource, { tokens: estimatedTokens });

    if (!permit.allowed) {
      throw new Error(`Rate limit exceeded for resource '${resource}'`);
    }

    try {
      if (beforeUpstreamAttempt) {
        await beforeUpstreamAttempt(1);
      }
      return await this.realLLM.chatWithTools(messages, options);
    } finally {
      await permit.release();
    }
  }
}

/**
 * Create a QueuedLLM wrapper.
 *
 * @param broker - ResourceBroker instance
 * @param llm - Real ILLM implementation
 * @returns Wrapped ILLM that routes through broker
 */
export function createQueuedLLM(broker: IResourceBroker, llm: ILLM): QueuedLLM {
  return new QueuedLLM(broker, llm);
}
