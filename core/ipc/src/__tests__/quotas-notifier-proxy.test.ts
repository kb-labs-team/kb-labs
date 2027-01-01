import { describe, expect, it, vi } from 'vitest';
import type {
  CanonicalUsageRecord,
  IPlatformAdapters,
  IQuotasClient,
  LLMResponse,
} from '@kb-labs/core-platform';
import type { AdapterCall, AdapterResponse } from '@kb-labs/core-platform/serializable';
import { serialize } from '@kb-labs/core-platform/serializable';
import type { ITransport } from '../transport/transport.js';
import { NotifierProxy } from '../proxy/notifier-proxy.js';
import { QuotasHostProxy } from '../proxy/quotas-host-proxy.js';
import { LLMProxy, extractCanonicalUsage } from '../proxy/llm-proxy.js';
import { createProxyPlatform } from '../proxy/create-proxy-platform.js';
import { resolveIPCAdapter, resolveIPCMethod } from '../ipc/adapter-route.js';
import { PlatformRPCDispatcher } from '../ipc/platform-rpc-dispatcher.js';

function createTestTransport(
  onSend?: (call: AdapterCall, emitPush: (msg: unknown) => void) => Promise<AdapterResponse>,
) {
  const pushHandlers = new Set<(msg: unknown) => void>();
  const calls: AdapterCall[] = [];
  const emitPush = (msg: unknown) => {
    for (const handler of pushHandlers) {
      handler(msg);
    }
  };
  const transport: ITransport = {
    send: vi.fn(async (call: AdapterCall): Promise<AdapterResponse> => {
      calls.push(call);
      if (onSend) {
        return onSend(call, emitPush);
      }
      return { type: 'adapter:response', requestId: call.requestId, result: null };
    }),
    sendMessage: vi.fn(() => {}),
    onPushMessage: vi.fn((handler: (msg: unknown) => void) => {
      pushHandlers.add(handler);
      return () => {
        pushHandlers.delete(handler);
      };
    }),
    close: vi.fn(async () => {}),
    isClosed: vi.fn(() => false),
  };
  return { transport, calls, emitPush };
}

describe('NotifierProxy, QuotasHostProxy, and LLMProxy usage propagation', () => {
  it('NotifierProxy forwards notify() over IPC and rejects subscribe()', async () => {
    const { transport, calls } = createTestTransport();
    const notifier = new NotifierProxy(transport);

    await notifier.notify({
      title: 'Quota alert',
      body: '80% budget used',
      severity: 'warn',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.adapter).toBe('notifier');
    expect(calls[0]!.method).toBe('notify');
    expect(() => notifier.subscribe({}, async () => {})).toThrow(/host-only/i);
  });

  it('QuotasHostProxy forwards read-only getStatus() over IPC', async () => {
    const statusPayload = {
      items: [],
      parentHealth: 'healthy' as const,
      evaluatedAtMs: 123456,
    };
    const { transport, calls } = createTestTransport(async (call) => ({
      type: 'adapter:response',
      requestId: call.requestId,
      result: serialize(statusPayload),
    }));

    const quotas = new QuotasHostProxy(transport);
    const result = await quotas.getStatus({ resource: 'llm', projectId: 'prj-1' });

    expect(result).toEqual(statusPayload);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.adapter).toBe('quotas');
    expect(calls[0]!.method).toBe('getStatus');
  });

  it('createProxyPlatform exposes both notifier and read-only quotas proxies', async () => {
    const { transport } = createTestTransport();
    const platform = createProxyPlatform({ transport });

    expect(platform.notifier).toBeInstanceOf(NotifierProxy);
    expect(platform.quotas).toBeInstanceOf(QuotasHostProxy);
  });

  it('resolveIPCAdapter / resolveIPCMethod restrict notifier to notify and quotas to getStatus', () => {
    const notifier = { notify: vi.fn(), subscribe: vi.fn() };
    const quotas: IQuotasClient = { getStatus: vi.fn() };
    const platform = { notifier, quotas } as unknown as IPlatformAdapters;

    expect(resolveIPCAdapter(platform, 'notifier' as never)).toBe(notifier);
    expect(resolveIPCMethod('notifier' as never, notifier, 'notify')).toBe(notifier.notify);
    expect(() => resolveIPCMethod('notifier' as never, notifier, 'subscribe')).toThrow(/not exposed/i);

    expect(resolveIPCAdapter(platform, 'quotas' as never)).toBe(quotas);
    expect(resolveIPCMethod('quotas' as never, quotas, 'getStatus')).toBe(quotas.getStatus);
    expect(() => resolveIPCMethod('quotas' as never, quotas, 'upsertPolicy')).toThrow(/not exposed/i);
  });

  it('LLMProxy propagates CanonicalUsageRecord via ipc.llm.usage push and response metadata', async () => {
    const canonicalUsage: CanonicalUsageRecord = {
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 12,
      cachedReadTokens: 2,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 7,
      reasoningOutputTokens: 0,
      providerCostUsd: '0.000123',
      pricingSource: 'provider',
      pricingRevision: 'rev-1',
      usageStatus: 'verified',
    };

    const { transport } = createTestTransport(async (call, emitPush) => {
      emitPush({ type: 'ipc.llm.usage', usage: canonicalUsage });
      const res: LLMResponse = {
        content: 'hello',
        model: 'gpt-4o-mini',
        usage: { promptTokens: 12, completionTokens: 7 },
      };
      return {
        type: 'adapter:response',
        requestId: call.requestId,
        result: serialize(res),
      };
    });

    const received: CanonicalUsageRecord[] = [];
    const llm = new LLMProxy(transport, { onUsage: (u) => received.push(u) });

    const response = await llm.complete('hi');
    expect(received).toEqual([canonicalUsage]);
    expect(llm.getLastUsage()).toEqual(canonicalUsage);
    expect(extractCanonicalUsage(response)).toEqual(canonicalUsage);
  });

  it('PlatformRPCDispatcher emits ipc.llm.usage push message and enforces allowedAdapters', async () => {
    const canonicalUsage: CanonicalUsageRecord = {
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 5,
      cachedReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 3,
      reasoningOutputTokens: 0,
      pricingSource: 'config',
      usageStatus: 'verified',
    };
    const sent: Array<Record<string, unknown>> = [];
    const platform = {
      llm: {
        complete: vi.fn(async () => ({
          content: 'done',
          model: 'gpt-4o-mini',
          usage: {
            promptTokens: 5,
            completionTokens: 3,
            providerUsage: { canonicalUsage },
          },
        })),
        stream: vi.fn(),
      },
      notifier: { notify: vi.fn(async () => {}), subscribe: vi.fn() },
    } as unknown as IPlatformAdapters;

    const dispatcher = new PlatformRPCDispatcher(
      platform,
      (msg) => { sent.push(msg); },
      { allowedAdapters: ['llm'] },
    );

    await dispatcher.dispatch({
      version: 1,
      type: 'adapter:call',
      requestId: 'req-llm',
      adapter: 'llm',
      method: 'complete',
      args: [serialize('hello')],
    });

    expect(sent.some((m) => m.type === 'ipc.llm.usage')).toBe(true);
    expect(sent.some((m) => m.type === 'adapter:response' && !m.error)).toBe(true);

    sent.length = 0;
    await dispatcher.dispatch({
      version: 1,
      type: 'adapter:call',
      requestId: 'req-notifier-denied',
      adapter: 'notifier',
      method: 'notify',
      args: [serialize({ title: 't', body: 'b' })],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.error).toBeDefined();
  });
});
