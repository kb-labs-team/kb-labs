import { describe, expect, it, vi } from 'vitest';
import type {
  CanonicalUsageRecord,
  IPlatformAdapters,
  IQuotasClient,
  LLMResponse,
} from '@kb-labs/core-platform';
import type { AdapterCall, AdapterResponse } from '@kb-labs/core-platform/serializable';
import { serialize } from '@kb-labs/core-platform/serializable';
import type { ITransport } from '../../transport/transport.js';
import { QuotasHostProxy, createQuotasHostProxy } from '../quotas-host-proxy.js';
import { LLMProxy, extractCanonicalUsage } from '../llm-proxy.js';
import { resolveIPCAdapter, resolveIPCMethod } from '../../ipc/adapter-route.js';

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

describe('QuotasHostProxy', () => {
  it('forwards read-only getStatus() over IPC', async () => {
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

  it('forwards getStatus() with no options as empty args array', async () => {
    const statusPayload = {
      items: [],
      parentHealth: 'healthy' as const,
      evaluatedAtMs: 789,
    };
    const { transport, calls } = createTestTransport(async (call) => ({
      type: 'adapter:response',
      requestId: call.requestId,
      result: serialize(statusPayload),
    }));

    const quotas = createQuotasHostProxy(transport);
    const result = await quotas.getStatus();

    expect(result).toEqual(statusPayload);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([]);
  });

  it('resolveIPCAdapter / resolveIPCMethod restrict quotas to getStatus', () => {
    const quotas: IQuotasClient = { getStatus: vi.fn() };
    const platform = { quotas } as unknown as IPlatformAdapters;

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
});
