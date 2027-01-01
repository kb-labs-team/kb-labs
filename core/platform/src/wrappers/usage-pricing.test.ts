import { describe, expect, it, vi } from 'vitest';
import { buildUsageAnalytics, AnalyticsLLM } from './analytics-llm.js';
import { AnalyticsEmbeddings } from './analytics-embeddings.js';
import type { IAnalytics } from '../adapters/analytics.js';
import type { ILLM } from '../adapters/llm.js';
import type { IEmbeddings } from '../adapters/embeddings.js';

describe('usage pricing', () => {
  // case: S-121.13
  it('prefers provider cost including zero, then config, then built-in, then unknown', () => {
    const response = { content: '', model: 'gpt-4o-mini', usage: { promptTokens: 100, completionTokens: 50 } };
    const rates = { llm: { 'gpt-4o-mini': { input: 2, output: 4 } } };
    expect(buildUsageAnalytics({ ...response, costUsd: 0 }, rates)).toMatchObject({
      pricedCount: 1, pricedCostUsd: 0, pricingSource: 'provider', totalTokens: 150,
    });
    expect(buildUsageAnalytics(response, rates)).toMatchObject({
      pricedCount: 1, pricedCostUsd: 0.0004, pricingSource: 'config',
    });
    expect(buildUsageAnalytics(response)).toMatchObject({ pricedCount: 1, pricingSource: 'builtin' });
    expect(buildUsageAnalytics({ ...response, model: 'unknown' }, rates)).toMatchObject({
      pricedCount: 0, pricingSource: 'unknown', totalTokens: 150,
    });
    expect(buildUsageAnalytics({ ...response, model: 'unknown' }, rates)).not.toHaveProperty('pricedCostUsd');
  });

  // case: S-121.13
  it('records tool and embedding usage from the actual response', async () => {
    const track = vi.fn(async (_event: string, _properties?: Record<string, unknown>) => {});
    const analytics: IAnalytics = { track, identify: vi.fn(), flush: vi.fn() };
    const llm: ILLM = {
      complete: vi.fn(async () => ({ content: '', model: 'custom', costUsd: 0.25, usage: { promptTokens: 2, completionTokens: 3 } })),
      stream: vi.fn(async function* () { yield ''; }),
      chatWithTools: vi.fn(async () => ({ content: '', model: 'custom', costUsd: 0.25, usage: { promptTokens: 2, completionTokens: 3 }, toolCalls: [] })),
    };
    const embeddings: IEmbeddings = {
      dimensions: 2, getDimensions: async () => 2,
      embed: async () => [1, 2], embedBatch: async () => [[1, 2]],
      embedWithUsage: async () => ({ vectors: [[1, 2]], model: 'custom-embed', totalTokens: 12, costUsd: 0 }),
      embedBatchWithUsage: async () => ({ vectors: [[1, 2]], model: 'custom-embed', totalTokens: 12 }),
    };
    await new AnalyticsLLM(llm, analytics).complete('hello');
    const wrapped = new AnalyticsEmbeddings(embeddings, analytics, { embeddings: { 'custom-embed': { input: 3 } } });
    await wrapped.embed('hello');
    await wrapped.embedBatch(['hello']);
    expect(track).toHaveBeenCalledWith('llm.completion.completed', expect.objectContaining({ pricedCostUsd: 0.25, pricingSource: 'provider' }));
    expect(track).toHaveBeenCalledWith('embeddings.embed.completed', expect.objectContaining({ pricedCount: 1, pricedCostUsd: 0, pricingSource: 'provider', totalTokens: 12 }));
    expect(track).toHaveBeenCalledWith('embeddings.embedBatch.completed', expect.objectContaining({ pricedCount: 1, pricedCostUsd: 0.000036, pricingSource: 'config', totalTokens: 12 }));
  });

  // case: S-121.13
  it('marks streams without usage as unpriced even when the model has a rate', async () => {
    const track = vi.fn(async (_event: string, _properties?: Record<string, unknown>) => {});
    const analytics: IAnalytics = { track, identify: vi.fn(), flush: vi.fn() };
    const llm: ILLM = {
      complete: vi.fn(async () => ({ content: '', model: 'gpt-4o-mini', usage: { promptTokens: 1, completionTokens: 1 } })),
      stream: vi.fn(async function* () { yield 'hello'; }),
    };
    for await (const _chunk of new AnalyticsLLM(llm, analytics).stream('hello', { model: 'gpt-4o-mini' })) { /* consume */ }
    const completed = track.mock.calls.find(([event]) => event === 'llm.stream.completed')?.[1];
    expect(completed).toMatchObject({ pricedCount: 0, pricingSource: 'unknown' });
    expect(completed).not.toHaveProperty('pricedCostUsd');
  });

  // case: S-483.4
  it('records actual stream usage, pricing, disjoint tokens, and verbatim providerCostUsd when adapter emits onUsage', async () => {
    const track = vi.fn(async (_event: string, _properties?: Record<string, unknown>) => {});
    const analytics: IAnalytics = { track, identify: vi.fn(), flush: vi.fn() };
    const callerSeen: unknown[] = [];
    const llm: ILLM = {
      complete: vi.fn(async () => ({ content: '', model: 'gpt-4o-mini', usage: { promptTokens: 1, completionTokens: 1 } })),
      stream: vi.fn(async function* (_prompt, options) {
        yield 'hel';
        yield 'lo';
        const cb = (options as { onUsage?: (u: Record<string, unknown>) => void } | undefined)?.onUsage;
        cb?.({
          model: 'gpt-4o-mini-2024-07-18',
          promptTokens: 100,
          completionTokens: 50,
          cacheReadTokens: 20,
          cacheWriteTokens: 15,
          cacheWrite5mTokens: 10,
          cacheWrite1hTokens: 5,
          reasoningTokens: 8,
          costUsd: '0.000123456789012',
        });
      }),
    };

    const options = {
      model: 'gpt-4o-mini',
      metadata: {
        provider: 'openai',
        onUsage: (u: unknown) => callerSeen.push(u),
      },
    } as Parameters<AnalyticsLLM['stream']>[1];
    for await (const _chunk of new AnalyticsLLM(llm, analytics).stream('hello', options)) { /* consume */ }

    expect(callerSeen).toHaveLength(1);
    const completed = track.mock.calls.find(([event]) => event === 'llm.stream.completed')?.[1];
    expect(completed).toMatchObject({
      pricedCount: 1,
      pricingSource: 'provider',
      pricedCostUsd: 0.000123456789012,
      providerCostUsd: '0.000123456789012',
      model: 'gpt-4o-mini-2024-07-18',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      cacheReadTokens: 20,
      cacheWriteTokens: 15,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      reasoningTokens: 8,
      totalChunks: 2,
      totalLength: 5,
    });
  });

  // case: S-483.4
  it('prices stream usage via builtin rates and ignores malformed string costUsd', async () => {
    const track = vi.fn(async (_event: string, _properties?: Record<string, unknown>) => {});
    const analytics: IAnalytics = { track, identify: vi.fn(), flush: vi.fn() };
    const llm: ILLM = {
      complete: vi.fn(async () => ({ content: '', model: 'gpt-4o-mini', usage: { promptTokens: 1, completionTokens: 1 } })),
      stream: vi.fn(async function* (_prompt, options) {
        yield 'ok';
        const cb = (options as { onUsage?: (u: Record<string, unknown>) => void } | undefined)?.onUsage;
        cb?.({
          model: 'gpt-4o-mini',
          promptTokens: 1000,
          completionTokens: 500,
          costUsd: 'NaN',
        });
      }),
    };

    for await (const _chunk of new AnalyticsLLM(llm, analytics).stream('hello', { model: 'gpt-4o-mini' })) { /* consume */ }
    const completed = track.mock.calls.find(([event]) => event === 'llm.stream.completed')?.[1];
    expect(completed).toMatchObject({
      pricedCount: 1,
      pricingSource: 'builtin',
      promptTokens: 1000,
      completionTokens: 500,
    });
    expect(completed).not.toHaveProperty('providerCostUsd');
  });

  // case: S-121.13
  it('never estimates embedding tokens from character length', async () => {
    const track = vi.fn(async (_event: string, _properties?: Record<string, unknown>) => {});
    const analytics: IAnalytics = { track, identify: vi.fn(), flush: vi.fn() };
    const raw: IEmbeddings = { dimensions: 1, getDimensions: async () => 1, embed: async () => [1], embedBatch: async () => [[1]] };
    await new AnalyticsEmbeddings(raw, analytics).embed('some text');
    expect(track).toHaveBeenCalledWith('embeddings.embed.completed', expect.objectContaining({ pricedCount: 0, pricingSource: 'unknown' }));
    expect(track.mock.calls.find(([event]) => event === 'embeddings.embed.completed')?.[1]).not.toHaveProperty('pricedCostUsd');
  });
});
