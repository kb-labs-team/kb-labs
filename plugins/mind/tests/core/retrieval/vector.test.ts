import { describe, it, expect, vi } from 'vitest';
import { vectorSearch } from '../../../src/core/retrieval/vector.js';
import type { IVectorStore } from '../../../src/core/services/index.js';

function makeVectorStore(count = 1): IVectorStore {
  return {
    count: vi.fn().mockResolvedValue(count),
    search: vi.fn().mockResolvedValue([]),
  } as unknown as IVectorStore;
}

describe('vectorSearch — credential error propagation', () => {
  // case: S-054.24, S-054.6
  it('re-throws cross-realm AdapterCredentialsMissingError from embed without wrapping', async () => {
    const store = makeVectorStore(3);
    const err = Object.assign(new Error('Adapter "embeddings" is missing OPENAI_API_KEY.'), {
      name: 'AdapterCredentialsMissingError',
    });

    await expect(vectorSearch('hello', store, vi.fn().mockRejectedValue(err), 'idx', 5))
      .rejects.toBe(err);
  });

  // case: S-054.24, S-054.6
  it('re-throws errors with code KB_ADAPTER_CREDENTIALS_MISSING from embed without wrapping', async () => {
    const store = makeVectorStore(3);
    const err = Object.assign(new Error('Missing credentials'), {
      code: 'KB_ADAPTER_CREDENTIALS_MISSING',
    });

    await expect(vectorSearch('hello', store, vi.fn().mockRejectedValue(err), 'idx', 5))
      .rejects.toBe(err);
  });

  it('wraps unrelated embedding errors with context', async () => {
    const store = makeVectorStore(3);
    await expect(vectorSearch('hello', store, vi.fn().mockRejectedValue(new Error('socket hang up')), 'idx', 5))
      .rejects.toThrow('mind: query embedding failed — socket hang up');
  });
});
