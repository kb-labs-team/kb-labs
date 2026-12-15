import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ llm: undefined as unknown }));
vi.mock('./use-platform.js', () => ({ usePlatform: () => state }));

import { useLLM } from './use-llm.js';

describe('tier-bound LLM', () => {
  // case: S-368.2
  it('checks capabilities and forwards effort to the same resolved tier and model', async () => {
    const capabilities = { cache: { supported: false }, stream: { supported: true }, reasoningEfforts: ['low', 'medium', 'high'] };
    const adapter = {
      getProtocolCapabilities: vi.fn(async () => capabilities),
      chatWithTools: vi.fn(async () => ({ content: 'ok', model: 'routed-model', usage: { promptTokens: 1, completionTokens: 1 } })),
    };
    const resolveAdapter = vi.fn(async () => ({ adapter, model: 'routed-model', tier: 'large' }));
    state.llm = { getConfiguredTier: () => 'medium', resolve: vi.fn(), resolveAdapter };
    const llm = useLLM({ tier: 'large' });
    expect(await llm?.getProtocolCapabilities?.()).toEqual(capabilities);
    await llm?.chatWithTools?.([{ role: 'user', content: 'hello' }], { tools: [], reasoningEffort: 'high' });
    expect(resolveAdapter).toHaveBeenCalledOnce();
    expect(resolveAdapter).toHaveBeenCalledWith({ tier: 'large' });
    expect(adapter.chatWithTools).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
      model: 'routed-model', reasoningEffort: 'high', metadata: expect.objectContaining({ tier: 'large' }),
    }));
  });

  // case: S-368.5
  it('probes each resolved model on an independent adapter and forwards its effort', async () => {
    const adapter = {
      getProtocolCapabilities: vi.fn(async ({ model }: { model?: string }) => ({
        cache: { supported: false }, stream: { supported: true },
        reasoningEfforts: model === 'custom-fast' ? ['low'] : ['low', 'medium', 'high'],
      })),
      chatWithTools: vi.fn(async () => ({ content: 'ok', model: 'custom-deep', usage: { promptTokens: 1, completionTokens: 1 } })),
      complete: vi.fn(async () => ({ content: 'ok', model: 'custom-deep', usage: { promptTokens: 1, completionTokens: 1 } })),
      stream: vi.fn(async function* () { yield 'ok'; }),
    };
    const resolveAdapter = vi.fn(async ({ tier }: { tier: string }) => ({
      adapter, model: tier === 'small' ? 'custom-fast' : 'custom-deep', tier,
    }));
    state.llm = { getConfiguredTier: () => 'medium', resolve: vi.fn(), resolveAdapter };
    const small = useLLM({ tier: 'small' });
    const large = useLLM({ tier: 'large' });
    expect((await small?.getProtocolCapabilities?.())?.reasoningEfforts).toEqual(['low']);
    expect((await large?.getProtocolCapabilities?.())?.reasoningEfforts).toEqual(['low', 'medium', 'high']);
    await large?.chatWithTools?.([{ role: 'user', content: 'hello' }], { tools: [], reasoningEffort: 'high' });
    await large?.complete('hello', { reasoningEffort: 'high' });
    if (large) {
      for await (const _chunk of large.stream('hello', { reasoningEffort: 'high' })) { /* consume */ }
    }
    expect(adapter.getProtocolCapabilities).toHaveBeenCalledWith({ model: 'custom-fast' });
    expect(adapter.getProtocolCapabilities).toHaveBeenCalledWith({ model: 'custom-deep' });
    expect(adapter.chatWithTools).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
      model: 'custom-deep', reasoningEffort: 'high',
    }));
    expect(adapter.complete).toHaveBeenCalledWith('hello', expect.objectContaining({ model: 'custom-deep', reasoningEffort: 'high' }));
    expect(adapter.stream).toHaveBeenCalledWith('hello', expect.objectContaining({ model: 'custom-deep', reasoningEffort: 'high' }));
    await expect(small?.complete('hello', { reasoningEffort: 'high' })).rejects.toThrow('reasoning effort');
  });

  // case: S-368.5
  it('uses the legacy provider default when effort is omitted and rejects unsupported effort', async () => {
    const adapter = { complete: vi.fn(async () => ({ content: 'ok', model: 'legacy', usage: { promptTokens: 1, completionTokens: 1 } })) };
    state.llm = { getConfiguredTier: () => 'medium', resolve: vi.fn(), resolveAdapter: async () => ({ adapter, model: 'legacy', tier: 'medium' }) };
    const llm = useLLM({ tier: 'medium' });
    await llm?.complete('hello');
    await expect(llm?.complete('hello', { reasoningEffort: 'low' })).rejects.toThrow('reasoning effort');
    expect(adapter.complete).toHaveBeenCalledOnce();
  });

  // case: S-368.5
  it('guards a non-router legacy adapter without requiring a tier binding', async () => {
    const adapter = { complete: vi.fn(async () => ({ content: 'ok', model: 'legacy', usage: { promptTokens: 1, completionTokens: 1 } })) };
    state.llm = adapter;
    const llm = useLLM();
    await llm?.complete('hello');
    await expect(llm?.complete('hello', { reasoningEffort: 'high' })).rejects.toThrow('reasoning effort');
    expect(adapter.complete).toHaveBeenCalledOnce();
  });

  // case: S-368.5
  it('preserves the direct router when no tier is requested', () => {
    const router = { getConfiguredTier: () => 'medium', resolve: vi.fn(), resolveAdapter: vi.fn() };
    state.llm = router;
    expect(useLLM()).toBe(router);
  });

  // case: S-368.5
  it('probes the explicitly overridden model before generating', async () => {
    const adapter = {
      getProtocolCapabilities: vi.fn(async ({ model }: { model?: string }) => ({
        cache: { supported: false }, stream: { supported: true },
        reasoningEfforts: model === 'custom-fast' ? ['low'] : ['high'],
      })),
      complete: vi.fn(async () => ({ content: 'ok', model: 'custom-deep', usage: { promptTokens: 1, completionTokens: 1 } })),
    };
    state.llm = { getConfiguredTier: () => 'medium', resolve: vi.fn(), resolveAdapter: async () => ({ adapter, model: 'custom-fast', tier: 'small' }) };
    const llm = useLLM({ tier: 'small' });
    await llm?.complete('hello', { model: 'custom-deep', reasoningEffort: 'high' });
    expect(adapter.getProtocolCapabilities).toHaveBeenCalledWith({ model: 'custom-deep' });
    expect(adapter.complete).toHaveBeenCalledWith('hello', expect.objectContaining({ model: 'custom-deep', reasoningEffort: 'high' }));
  });
});
