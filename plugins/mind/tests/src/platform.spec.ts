import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeTestServices } from '../../src/core/testing';

const mockHooks = vi.hoisted(() => ({
  useVectorStore: vi.fn(),
  useEmbeddings: vi.fn(),
  useStorage: vi.fn(),
  useCache: vi.fn(),
  useLLM: vi.fn(),
  useLogger: vi.fn(),
  useConfig: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useVectorStore: mockHooks.useVectorStore,
    useEmbeddings: mockHooks.useEmbeddings,
    useStorage: mockHooks.useStorage,
    useCache: mockHooks.useCache,
    useLLM: mockHooks.useLLM,
    useLogger: mockHooks.useLogger,
    useConfig: mockHooks.useConfig,
  };
});

import { buildServices } from '../../src/platform';

describe('mind buildServices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const services = makeTestServices();
    mockHooks.useVectorStore.mockReturnValue(services.vectorStore);
    mockHooks.useEmbeddings.mockReturnValue(services.embeddings);
    mockHooks.useStorage.mockReturnValue(services.storage);
    mockHooks.useCache.mockReturnValue(services.cache);
    mockHooks.useLLM.mockReturnValue(undefined);
    mockHooks.useLogger.mockReturnValue(services.logger);
  });

  // case: S-016.6
  it('succeeds without llm configured so non-LLM operations can run', () => {
    const services = buildServices();
    expect(services.vectorStore).toBeDefined();
    expect(services.embeddings).toBeDefined();
    expect(services.storage).toBeDefined();
    expect(services.cache).toBeDefined();
    expect(services.llm).toBeUndefined();
  });

  it('still fails fast when a required non-LLM adapter is missing', () => {
    mockHooks.useVectorStore.mockReturnValue(undefined);
    expect(() => buildServices()).toThrow(/vectorStore/);
  });
});
