/**
 * @module @kb-labs/core-ipc/proxy
 * IPC proxy for ILLM adapter.
 *
 * This proxy forwards all LLM operations to the parent process via IPC.
 * The parent process owns the real LLM adapter (e.g., OpenAILLM).
 *
 * Benefits:
 * - Single LLM instance (shared rate limiter across all workers)
 * - Reduced memory usage (no duplicate API clients)
 * - Centralized quota enforcement (tenant rate limits)
 *
 * Note: true token-by-token streaming is not supported over IPC.
 * This proxy falls back to complete() and emits a single chunk.
 *
 * @example
 * ```typescript
 * import { LLMProxy, createIPCTransport } from '@kb-labs/core-ipc';
 *
 * // In child process (sandbox worker)
 * const transport = createIPCTransport();
 * const llm = new LLMProxy(transport);
 *
 * // Use like normal ILLM
 * const response = await llm.complete('What is TypeScript?', {
 *   model: 'gpt-4',
 *   temperature: 0.7,
 *   maxTokens: 500,
 * });
 * ```
 */

import { randomUUID } from 'node:crypto';
import type {
  CanonicalUsageRecord,
  ILLM,
  LLMOptions,
  LLMResponse,
  LLMMessage,
  LLMToolCallOptions,
  LLMToolCallResponse,
  LLMProtocolCapabilities,
  LLMCapabilityOptions,
} from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport';
import { RemoteAdapter } from './remote-adapter';

/** Callback invoked when canonical LLM usage metadata is received over IPC. */
export type LLMUsageListener = (usage: CanonicalUsageRecord) => void;

/** Optional configuration for `LLMProxy`. */
export interface LLMProxyOptions {
  /** Listener notified for every canonical usage event received over IPC. */
  onUsage?: LLMUsageListener;
}

/** Narrow a value to a `CanonicalUsageRecord`. */
function isCanonicalUsageRecord(value: unknown): value is CanonicalUsageRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.provider === 'string' &&
    typeof v.model === 'string' &&
    typeof v.usageStatus === 'string' &&
    typeof v.inputTokens === 'number' &&
    typeof v.outputTokens === 'number'
  );
}

/**
 * Extract a `CanonicalUsageRecord` from an `LLMResponse` if present either at
 * top-level `canonicalUsage` or nested under `usage.providerUsage.canonicalUsage`.
 */
export function extractCanonicalUsage(
  response: LLMResponse | undefined,
): CanonicalUsageRecord | undefined {
  if (!response || typeof response !== 'object') {
    return undefined;
  }
  const topLevel = (response as { canonicalUsage?: unknown }).canonicalUsage;
  if (isCanonicalUsageRecord(topLevel)) {
    return topLevel;
  }
  const nested = response.usage?.providerUsage?.canonicalUsage;
  if (isCanonicalUsageRecord(nested)) {
    return nested;
  }
  return undefined;
}

function attachCanonicalUsage<T extends LLMResponse>(
  response: T,
  usage: CanonicalUsageRecord | undefined,
): T {
  if (!usage) {
    return response;
  }
  const existing = extractCanonicalUsage(response);
  if (existing) {
    return response;
  }
  return {
    ...response,
    usage: {
      ...response.usage,
      providerUsage: {
        ...(response.usage?.providerUsage ?? {}),
        canonicalUsage: usage,
      },
    },
  };
}

/**
 * IPC proxy for ILLM adapter.
 *
 * All method calls are forwarded to the parent process via IPC.
 * The parent process executes the call on the real LLM adapter
 * (e.g., OpenAILLM) and returns the result.
 *
 * **Limitation**: true token-by-token `stream()` is not supported over IPC.
 * Streaming requires bidirectional communication which is not
 * currently implemented. This proxy falls back to `complete()`.
 */
export class LLMProxy extends RemoteAdapter<ILLM> implements ILLM {
  private readonly usageListeners = new Set<LLMUsageListener>();
  private lastUsage?: CanonicalUsageRecord;

  /**
   * Create an LLM proxy.
   *
   * @param transport - IPC transport to communicate with parent
   * @param options - Optional proxy settings (e.g. canonical usage callback)
   */
  constructor(transport: ITransport, options?: LLMProxyOptions) {
    super('llm', transport);
    if (options?.onUsage) {
      this.usageListeners.add(options.onUsage);
    }
  }

  /**
   * Subscribe to canonical LLM usage records delivered via response metadata or
   * `ipc.llm.usage` push messages.
   */
  onUsage(listener: LLMUsageListener): () => void {
    this.usageListeners.add(listener);
    return () => {
      this.usageListeners.delete(listener);
    };
  }

  /**
   * Return the most recently observed `CanonicalUsageRecord`, if any.
   */
  getLastUsage(): CanonicalUsageRecord | undefined {
    return this.lastUsage;
  }

  private emitUsage(usage: CanonicalUsageRecord): void {
    this.lastUsage = usage;
    for (const listener of this.usageListeners) {
      listener(usage);
    }
  }

  private subscribeUsagePush(streamId?: string): {
    unsubscribe: () => void;
    getPushedUsage: () => CanonicalUsageRecord | undefined;
  } {
    let pushedUsage: CanonicalUsageRecord | undefined;
    const unsubscribe = this.getTransport().onPushMessage((message) => {
      if (
        typeof message !== 'object' ||
        message === null ||
        !('type' in message) ||
        message.type !== 'ipc.llm.usage' ||
        !('usage' in message)
      ) {
        return;
      }
      const msgStreamId = 'streamId' in message ? message.streamId : undefined;
      if (streamId !== undefined && msgStreamId !== undefined && msgStreamId !== streamId) {
        return;
      }
      if (isCanonicalUsageRecord(message.usage)) {
        pushedUsage = message.usage;
        this.emitUsage(message.usage);
      }
    });
    return { unsubscribe, getPushedUsage: () => pushedUsage };
  }

  /**
   * Generate a completion for the given prompt.
   *
   * @param prompt - Text prompt
   * @param options - Optional generation options
   * @returns LLM response with content and token usage
   */
  async complete(prompt: string, options?: LLMOptions): Promise<LLMResponse> {
    const { signal, ...requestOptions } = options ?? {};
    const usageSub = this.subscribeUsagePush();
    try {
      const response = (await this.callRemote(
        'complete',
        [prompt, options ? requestOptions : undefined],
        undefined,
        signal,
      )) as LLMResponse;
      const responseUsage = extractCanonicalUsage(response);
      if (responseUsage) {
        this.emitUsage(responseUsage);
      }
      return attachCanonicalUsage(response, responseUsage ?? usageSub.getPushedUsage());
    } finally {
      usageSub.unsubscribe();
    }
  }

  async getProtocolCapabilities(options?: LLMCapabilityOptions): Promise<LLMProtocolCapabilities> {
    return await this.callRemote('getProtocolCapabilities', options ? [options] : []) as LLMProtocolCapabilities;
  }

  /**
   * Stream a completion for the given prompt.
   *
   * **Fallback over IPC**: Uses complete() and emits a single chunk.
   *
   * Streaming requires bidirectional communication which is not
   * currently implemented in the IPC protocol. This fallback preserves
   * API compatibility for callers expecting AsyncIterable<string>.
   *
   * @param prompt - Text prompt
   * @param options - Optional generation options
   * @returns Async iterable with a single chunk from complete()
   */
  async *stream(prompt: string, options?: LLMOptions): AsyncIterable<string> {
    console.warn('[LLMProxy] stream() fallback via complete() over IPC.');
    const response = await this.complete(prompt, options);
    if (response.content) {
      yield response.content;
    }
  }

  /**
   * Chat with native tool calling support.
   *
   * Forwards tool calling request to parent process via IPC.
   *
   * @param messages - Conversation history
   * @param options - Options including tools and tool choice
   * @returns LLM response with optional tool calls
   */
  async chatWithTools(
    messages: LLMMessage[],
    options: LLMToolCallOptions
  ): Promise<LLMToolCallResponse> {
    const { signal, onTextDelta, ...requestOptions } = options;
    const streamId = onTextDelta ? randomUUID() : undefined;
    const usageSub = this.subscribeUsagePush(streamId);
    const unsubscribe = streamId ? this.getTransport().onPushMessage((message) => {
      if (typeof message !== 'object' || message === null || !('type' in message)
        || message.type !== 'llm:delta' || !('streamId' in message) || message.streamId !== streamId
        || !('chunk' in message) || typeof message.chunk !== 'string') { return; }
      onTextDelta?.(message.chunk);
    }) : undefined;
    try {
      const response = (await this.callRemote('chatWithTools', [
        messages, streamId ? { ...requestOptions, streamId } : requestOptions,
      ], undefined, signal)) as LLMToolCallResponse;
      const responseUsage = extractCanonicalUsage(response);
      if (responseUsage) {
        this.emitUsage(responseUsage);
      }
      return attachCanonicalUsage(response, responseUsage ?? usageSub.getPushedUsage());
    } finally {
      unsubscribe?.();
      usageSub.unsubscribe();
    }
  }
}

/**
 * Create an LLM proxy with IPC transport.
 *
 * @param transport - IPC transport to use
 * @returns LLM proxy instance
 *
 * @example
 * ```typescript
 * import { createLLMProxy, createIPCTransport } from '@kb-labs/core-ipc';
 *
 * const transport = createIPCTransport();
 * const llm = createLLMProxy(transport);
 * ```
 */
export function createLLMProxy(transport: ITransport, options?: LLMProxyOptions): LLMProxy {
  return new LLMProxy(transport, options);
}
