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
    expect(create).toHaveBeenLastCalledWith({ model: 'text-embedding-3-small', input: 'one', encoding_format: 'float' });
    expect(await adapter.embedBatchWithUsage(['one', 'two'])).toEqual({
      vectors: [[1, 2], [3, 4]], model: 'text-embedding-3-small', totalTokens: 11,
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({ model: 'text-embedding-3-small', input: ['one', 'two'], encoding_format: 'float' });
    expect(await adapter.embed('three')).toEqual([5, 6]);
    expect(await adapter.embedBatch(['three'])).toEqual([[5, 6]]);
    expect(await adapter.embedBatchWithUsage([])).toEqual({ vectors: [], model: 'text-embedding-3-small', totalTokens: 0 });
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('forwards configured dimensions, chunks batches over 512, validates length, and does not mutate response.data', async () => {
    const adapter = new OpenAIEmbeddings({ apiKey: '  fixture-key  ', model: 'text-embedding-3-small', dimensions: 256 });
    expect(adapter.dimensions).toBe(256);

    const client = Reflect.get(adapter, 'client') as {
      embeddings: { create: (...args: unknown[]) => Promise<unknown> };
    };
    const batch1 = Array.from({ length: 512 }, (_, i) => ({ index: 511 - i, embedding: Array.from({ length: 256 }, () => 511 - i) }));
    const batch1OrderBefore = batch1.map((item) => item.index);
    const batch2 = [
      { index: 0, embedding: Array.from({ length: 256 }, () => 512) },
      { index: 1, embedding: Array.from({ length: 256 }, () => 513) },
    ];

    const create = vi.spyOn(client.embeddings, 'create')
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 100 }, data: batch1 })
      .mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 10 }, data: batch2 });

    const inputs = Array.from({ length: 514 }, (_, i) => `t-${i}`);
    const result = await adapter.embedBatchWithUsage(inputs);

    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenNthCalledWith(1, { model: 'text-embedding-3-small', input: inputs.slice(0, 512), encoding_format: 'float', dimensions: 256 });
    expect(create).toHaveBeenNthCalledWith(2, { model: 'text-embedding-3-small', input: inputs.slice(512), encoding_format: 'float', dimensions: 256 });
    expect(batch1.map((item) => item.index)).toEqual(batch1OrderBefore);
    expect(result.vectors).toHaveLength(514);
    expect(result.vectors[0]).toEqual(Array.from({ length: 256 }, () => 0));
    expect(result.vectors[513]).toEqual(Array.from({ length: 256 }, () => 513));
    expect(result.totalTokens).toBe(110);

    create.mockResolvedValueOnce({ model: 'text-embedding-3-small', usage: { total_tokens: 1 }, data: [{ index: 0, embedding: [1] }] });
    await expect(adapter.embedBatchWithUsage(['a', 'b'])).rejects.toThrow('returned 1 vectors for 2 inputs');

    create.mockResolvedValueOnce({
      model: 'text-embedding-3-small',
      usage: { total_tokens: 2 },
      data: [{ index: 0, embedding: new Array(256).fill(0) }, { index: 0, embedding: new Array(256).fill(1) }],
    });
    await expect(adapter.embedBatchWithUsage(['a', 'b'])).rejects.toThrow(/duplicate index/i);

    create.mockResolvedValueOnce({
      model: 'text-embedding-3-small',
      usage: { total_tokens: 2 },
      data: [{ index: 2, embedding: new Array(256).fill(0) }],
    });
    await expect(adapter.embedBatchWithUsage(['a'])).rejects.toThrow(/out-of-range index/i);

    create.mockResolvedValueOnce({
      model: 'text-embedding-3-small',
      usage: { total_tokens: 1 },
      data: [{ index: 0, embedding: [0.1, 0.2] }],
    });
    await expect(adapter.embedBatchWithUsage(['a'])).rejects.toThrow(/length 2, expected 256/i);
  });

  it('rejects whitespace-only API keys', async () => {
    const adapter = new OpenAIEmbeddings({ apiKey: '   ' });
    await expect(adapter.embed('hello')).rejects.toMatchObject({ code: 'KB_ADAPTER_CREDENTIALS_MISSING' });
  });
});
