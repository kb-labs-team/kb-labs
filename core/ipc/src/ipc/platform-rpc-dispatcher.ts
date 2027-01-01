import { withTransientEventBus } from '@kb-labs/core-platform';
import type { IPlatformAdapters, LLMResponse } from '@kb-labs/core-platform';
import type { AdapterCall, AdapterResponse, SerializableError } from '@kb-labs/core-platform/serializable';
import {
  isAdapterCall,
  isEventBusSubscribe,
  isEventBusUnsubscribe,
  serialize,
  deserialize,
} from '@kb-labs/core-platform/serializable';
import { resolveIPCAdapter, resolveIPCMethod } from './adapter-route';
import { createLLMCallOptions } from './llm-delta-options';
import { extractCanonicalUsage } from '../proxy/llm-proxy';

function serializeError(error: unknown): SerializableError {
  return serialize(error) as SerializableError;
}

export interface PlatformRPCDispatcherOptions {
  /** Host-side allowlist of adapter identifiers that may be called or subscribed to. */
  allowedAdapters?: readonly string[];
}

/** Owns adapter authorization, dispatch, and event-bus message handling. */
export class PlatformRPCDispatcher {
  private readonly eventBusSubs = new Map<string, () => void>();
  private readonly inFlight = new Map<string, AbortController>();
  private readonly allowedAdapters?: readonly string[];

  constructor(
    private readonly platform: IPlatformAdapters,
    private readonly send: (message: Record<string, unknown>) => void | Promise<void>,
    options?: PlatformRPCDispatcherOptions,
  ) {
    this.allowedAdapters = options?.allowedAdapters ? [...options.allowedAdapters] : undefined;
  }

  async dispatch(message: unknown): Promise<void> {
    if (typeof message === 'object' && message !== null
      && 'type' in message && message.type === 'adapter:cancel'
      && 'requestId' in message && typeof message.requestId === 'string') {
      this.inFlight.get(message.requestId)?.abort();
      return;
    }

    if (isEventBusSubscribe(message)) {
      if (this.allowedAdapters && !this.allowedAdapters.includes('eventBus')) { return; }
      if (!this.platform.eventBus) { return; }
      const { subscriptionId, topic } = message;
      const unsubscribe = withTransientEventBus(this.platform.eventBus).subscribe(topic, async (payload) => {
        await this.send({ type: 'eventbus:push', subscriptionId, topic, payload: serialize(payload) });
      });
      this.eventBusSubs.set(subscriptionId, unsubscribe);
      return;
    }

    if (isEventBusUnsubscribe(message)) {
      this.eventBusSubs.get(message.subscriptionId)?.();
      this.eventBusSubs.delete(message.subscriptionId);
      return;
    }

    if (!isAdapterCall(message)) { return; }
    const permissionError = this.checkPermission(message);
    if (permissionError) {
      await this.send({
        type: 'adapter:response',
        requestId: message.requestId,
        error: serializeError(permissionError),
      } satisfies AdapterResponse);
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(message.requestId, controller);
    try {
      const adapter = message.adapter === 'eventBus'
        ? withTransientEventBus(this.platform.eventBus)
        : resolveIPCAdapter(this.platform, message.adapter);
      const method = resolveIPCMethod(message.adapter, adapter, message.method);

      const args = message.args.map((arg) => deserialize(arg));
      let llmStreamId: string | undefined;
      if (message.adapter === 'llm' && (message.method === 'complete' || message.method === 'chatWithTools')) {
        const rawOptions = args[1];
        if (rawOptions && typeof rawOptions === 'object' && 'streamId' in rawOptions && typeof rawOptions.streamId === 'string') {
          llmStreamId = rawOptions.streamId;
        }
        args[1] = createLLMCallOptions(args[1], controller.signal, (delta) => {
          void Promise.resolve(this.send(delta)).catch(() => {});
        });
      }
      const result = await method.apply(adapter, args);
      if (message.adapter === 'llm' && (message.method === 'complete' || message.method === 'chatWithTools')) {
        const canonicalUsage = extractCanonicalUsage(result as LLMResponse | undefined);
        if (canonicalUsage) {
          void Promise.resolve(this.send({
            type: 'ipc.llm.usage',
            ...(llmStreamId ? { streamId: llmStreamId } : {}),
            usage: serialize(canonicalUsage),
          })).catch(() => {});
        }
      }
      await this.send({
        type: 'adapter:response',
        requestId: message.requestId,
        result: serialize(result),
      } satisfies AdapterResponse);
    } catch (error) {
      await this.send({
        type: 'adapter:response',
        requestId: message.requestId,
        error: serializeError(error),
      } satisfies AdapterResponse);
    } finally {
      this.inFlight.delete(message.requestId);
    }
  }

  close(): void {
    for (const unsubscribe of this.eventBusSubs.values()) { unsubscribe(); }
    for (const controller of this.inFlight.values()) { controller.abort(); }
    this.inFlight.clear();
    this.eventBusSubs.clear();
  }

  private checkPermission(call: AdapterCall): Error | undefined {
    if (this.allowedAdapters && !this.allowedAdapters.includes(call.adapter)) {
      return new Error(
        `Permission denied: adapter '${call.adapter}' not allowed by host. Allowed: ${this.allowedAdapters.join(', ')}`,
      );
    }
    const allowedAdapters = call.context?.permissions?.adapters;
    if (!allowedAdapters || allowedAdapters.includes(call.adapter)) { return undefined; }
    return new Error(
      `Permission denied: adapter '${call.adapter}' not allowed. Allowed: ${allowedAdapters.join(', ')}`,
    );
  }
}
