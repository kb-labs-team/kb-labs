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

  // case: S-500.7
  it('configures OpenAI embeddings client with maxRetries: 0', () => {
    const adapter = new OpenAIEmbeddings({ apiKey: 'fixture-key' });
    const client = Reflect.get(adapter, 'client') as { maxRetries?: number };
    expect(client.maxRetries).toBe(0);
  });

  // case: S-500.15
  it('tracks deterministic chunk IDs and notifies settled chunks vs pending_reconciliation on 500 and released on 503', async () => {
    const adapter = new OpenAIEmbeddings({ apiKey: 'fixture-key', model: 'text-embedding-3-small', dimensions: 2 });
    const client = Reflect.get(adapter, 'client') as {
      embeddings: { create: (...args: unknown[]) => Promise<unknown> };
    };
    const makeChunkResp = (size: number, tokens: number, cost: string) => ({
      model: 'text-embedding-3-small',
      usage: { total_tokens: tokens, cost_usd: cost },
      data: Array.from({ length: size }, (_, index) => ({ index, embedding: [index, 1] })),
    });
    const inputs = Array.from({ length: 2048 }, (_, i) => `item-${i}`);
    const create = vi.spyOn(client.embeddings, 'create')
      .mockResolvedValueOnce(makeChunkResp(512, 100, '0.000002000000000'))
      .mockResolvedValueOnce(makeChunkResp(512, 100, '0.000002000000000'))
      .mockResolvedValueOnce(makeChunkResp(512, 100, '0.000002000000000'))
      .mockRejectedValueOnce(Object.assign(new Error('ambiguous 500'), { status: 500 }));

    const settled: Array<{ chunkId?: string; chunkIndex: number; size: number; totalTokens?: number; costUsd?: string }> = [];
    const errors: Array<{ chunkId?: string; chunkIndex: number; zeroLiabilityConfirmed: boolean; reconciliationState: string }> = [];

    try {
      await adapter.embedBatchWithUsage(inputs, {
        operationId: 'op-emb-1',
        onChunkSettled: (event) => {
          settled.push({
            chunkId: event.chunkId,
            chunkIndex: event.chunkIndex,
            size: event.size,
            totalTokens: event.totalTokens,
            costUsd: event.costUsd,
          });
        },
        onChunkError: (event) => {
          errors.push({
            chunkId: event.chunkId,
            chunkIndex: event.chunkIndex,
            zeroLiabilityConfirmed: event.zeroLiabilityConfirmed,
            reconciliationState: event.reconciliationState,
          });
        },
      });
      throw new Error('expected ambiguous 500');
    } catch (caught) {
      expect((caught as { zeroLiabilityConfirmed?: boolean }).zeroLiabilityConfirmed).toBeUndefined();
    }

    expect(settled).toEqual([
      { chunkId: 'op-emb-1:chunk:0', chunkIndex: 0, size: 512, totalTokens: 100, costUsd: '0.000002000000000' },
      { chunkId: 'op-emb-1:chunk:1', chunkIndex: 1, size: 512, totalTokens: 100, costUsd: '0.000002000000000' },
      { chunkId: 'op-emb-1:chunk:2', chunkIndex: 2, size: 512, totalTokens: 100, costUsd: '0.000002000000000' },
    ]);
    expect(errors).toEqual([
      { chunkId: 'op-emb-1:chunk:3', chunkIndex: 3, zeroLiabilityConfirmed: false, reconciliationState: 'pending_reconciliation' },
    ]);

    create.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));
    const retryErrors: Array<{ chunkId?: string; zeroLiabilityConfirmed: boolean; reconciliationState: string }> = [];
    await expect(
      adapter.embedBatchWithUsage(['single'], {
        operationId: 'op-emb-2',
        onChunkError: (event) => {
          retryErrors.push({
            chunkId: event.chunkId,
            zeroLiabilityConfirmed: event.zeroLiabilityConfirmed,
            reconciliationState: event.reconciliationState,
          });
        },
      }),
    ).rejects.toMatchObject({ status: 429, zeroLiabilityConfirmed: true });
    expect(retryErrors).toEqual([
      { chunkId: 'op-emb-2:chunk:0', zeroLiabilityConfirmed: true, reconciliationState: 'released' },
    ]);

    create.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));
    await expect(adapter.embedWithUsage('x')).rejects.toMatchObject({ status: 401, zeroLiabilityConfirmed: true });
  });
});
