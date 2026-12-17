import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoyageAIEmbeddings } from './embeddings.js';

describe('Voyage AI embedding usage', () => {
  afterEach(() => vi.unstubAllGlobals());

  // case: S-121.13
  it('returns vectors and provider tokens from a single request per operation', async () => {
    const response = (data: Array<{ index: number; embedding: number[] }>, totalTokens: number) =>
      new Response(JSON.stringify({ model: 'voyage-3', usage: { total_tokens: totalTokens }, data }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    const fetch = vi.fn()
      .mockResolvedValueOnce(response([{ index: 0, embedding: [1, 2] }], 7))
      .mockResolvedValueOnce(response([{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] }], 11))
      .mockResolvedValueOnce(response([{ index: 0, embedding: [5, 6] }], 4))
      .mockResolvedValueOnce(response([{ index: 0, embedding: [5, 6] }], 4));
    vi.stubGlobal('fetch', fetch);
    const adapter = new VoyageAIEmbeddings({ apiKey: 'fixture-key', model: 'voyage-3', inputType: 'document' });

    expect(await adapter.embedWithUsage('one')).toEqual({ vectors: [[1, 2]], model: 'voyage-3', totalTokens: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ model: 'voyage-3', input: 'one', input_type: 'document' });
    expect(await adapter.embedBatchWithUsage(['one', 'two'])).toEqual({
      vectors: [[1, 2], [3, 4]], model: 'voyage-3', totalTokens: 11,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ model: 'voyage-3', input: ['one', 'two'], input_type: 'document' });
    expect(await adapter.embed('three')).toEqual([5, 6]);
    expect(await adapter.embedBatch(['three'])).toEqual([[5, 6]]);
    expect(await adapter.embedBatchWithUsage([])).toEqual({ vectors: [], model: 'voyage-3', totalTokens: 0 });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
