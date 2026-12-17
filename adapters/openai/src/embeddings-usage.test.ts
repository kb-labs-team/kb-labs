import { describe, expect, it, vi } from 'vitest';
import { OpenAIEmbeddings } from './embeddings.js';

describe('OpenAI embedding usage', () => {
  // case: S-121.13
  it('returns vectors and provider tokens from a single request per operation', async () => {
    const adapter = new OpenAIEmbeddings({ apiKey: 'fixture-key', model: 'text-embedding-3-small' });
    const client = Reflect.get(adapter, 'client') as {
      embeddings: { create: (...args: unknown[]) => Promise<unknown> };
    };
    const create = vi.spyOn(client.embeddings, 'create')
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 7 }, data: [{ index: 0, embedding: [1, 2] }] })
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 11 },
        data: [{ index: 1, embedding: [3, 4] }, { index: 0, embedding: [1, 2] }] })
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 4 }, data: [{ index: 0, embedding: [5, 6] }] })
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 4 }, data: [{ index: 0, embedding: [5, 6] }] });

    expect(await adapter.embedWithUsage('one')).toEqual({ vectors: [[1, 2]], model: 'text-embedding-3-small', totalTokens: 7 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenLastCalledWith({ model: 'text-embedding-3-small', input: 'one' });
    expect(await adapter.embedBatchWithUsage(['one', 'two'])).toEqual({
      vectors: [[1, 2], [3, 4]], model: 'text-embedding-3-small', totalTokens: 11,
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({ model: 'text-embedding-3-small', input: ['one', 'two'] });
    expect(await adapter.embed('three')).toEqual([5, 6]);
    expect(await adapter.embedBatch(['three'])).toEqual([[5, 6]]);
    expect(await adapter.embedBatchWithUsage([])).toEqual({ vectors: [], model: 'text-embedding-3-small', totalTokens: 0 });
    expect(create).toHaveBeenCalledTimes(4);
  });
});
