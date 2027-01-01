import { describe, expect, it, vi } from 'vitest';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { AdapterCall, AdapterResponse } from '@kb-labs/core-platform/serializable';
import { serialize } from '@kb-labs/core-platform/serializable';
import type { ITransport } from '../../transport/transport.js';
import { NotifierProxy, createNotifierProxy } from '../notifier-proxy.js';
import { QuotasHostProxy } from '../quotas-host-proxy.js';
import { createProxyPlatform } from '../create-proxy-platform.js';
import { resolveIPCAdapter, resolveIPCMethod } from '../../ipc/adapter-route.js';
import { PlatformRPCDispatcher } from '../../ipc/platform-rpc-dispatcher.js';
import type { CanonicalUsageRecord } from '@kb-labs/core-platform';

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

describe('NotifierProxy', () => {
  it('forwards notify() over IPC and rejects subscribe()', async () => {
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

  it('createNotifierProxy returns a NotifierProxy instance', () => {
    const { transport } = createTestTransport();
    expect(createNotifierProxy(transport)).toBeInstanceOf(NotifierProxy);
  });

  it('createProxyPlatform exposes both notifier and read-only quotas proxies', async () => {
    const { transport } = createTestTransport();
    const platform = createProxyPlatform({ transport });

    expect(platform.notifier).toBeInstanceOf(NotifierProxy);
    expect(platform.quotas).toBeInstanceOf(QuotasHostProxy);
  });

  it('resolveIPCAdapter / resolveIPCMethod restrict notifier to notify', () => {
    const notifier = { notify: vi.fn(), subscribe: vi.fn() };
    const platform = { notifier } as unknown as IPlatformAdapters;

    expect(resolveIPCAdapter(platform, 'notifier' as never)).toBe(notifier);
    expect(resolveIPCMethod('notifier' as never, notifier, 'notify')).toBe(notifier.notify);
    expect(() => resolveIPCMethod('notifier' as never, notifier, 'subscribe')).toThrow(/not exposed/i);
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
