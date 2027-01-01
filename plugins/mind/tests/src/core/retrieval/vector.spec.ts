import { describe, expect, it, vi } from 'vitest';
import { PluginError } from '@kb-labs/sdk';
import type { IVectorStore, VectorRecord } from '@kb-labs/sdk/adapters';
import { vectorSearch } from '../../../../src/core/retrieval/vector.js';

function vectorStore(count: () => Promise<number>): IVectorStore {
  return {
    search: vi.fn(async () => []),
    upsert: vi.fn(async (_vectors: VectorRecord[]) => {}),
    delete: vi.fn(async (_ids: string[]) => {}),
    count: vi.fn(count),
  };
}

describe('vectorSearch', () => {
  it('checks the vector capability before embedding and preserves its typed unavailable error', async () => {
    const missing = Object.assign(new Error('vectorStore is not configured'), {
      name: 'AdapterUnavailableError',
      slot: 'vectorStore',
      reason: 'not-configured',
    });
    const store = vectorStore(async () => { throw missing; });
    const embed = vi.fn(async () => [0.1, 0.2]);

    await expect(vectorSearch('query', store, embed, 'code', 10)).rejects.toBe(missing);
    expect(embed).not.toHaveBeenCalled();
  });

  it('skips embedding when the local vector namespace is empty', async () => {
    const store = vectorStore(async () => 0);
    const embed = vi.fn(async () => [0.1, 0.2]);

    await expect(vectorSearch('query', store, embed, 'code', 10)).resolves.toEqual([]);
    expect(store.count).toHaveBeenCalledWith('mind:code');
    expect(embed).not.toHaveBeenCalled();
    expect(store.search).not.toHaveBeenCalled();
  });

  it('uses mind: prefix on count and search and rethrows PluginError/PermissionError untouched', async () => {
    const store = vectorStore(async () => 2);
    const searchMock = vi.spyOn(store, 'search').mockResolvedValue([{ id: 'c1', score: 0.9 }]);
    const embed = vi.fn(async () => [0.1, 0.2]);

    await expect(vectorSearch('query', store, embed, 'code', 5)).resolves.toEqual([{ id: 'c1', score: 0.9 }]);
    expect(store.count).toHaveBeenCalledWith('mind:code');
    expect(searchMock).toHaveBeenCalledWith([0.1, 0.2], 5, undefined, 'mind:code');

    const denied = new PluginError('VectorStore collection denied', 'KB_PLUGIN_PERMISSION_DENIED', {
      plugin: '@kb-labs/mind',
      permission: 'platform.vectorStore',
    });
    const deniedStore = vectorStore(async () => { throw denied; });
    await expect(vectorSearch('query', deniedStore, embed, 'code', 5)).rejects.toBe(denied);
  });
});
