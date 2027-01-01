import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AdapterUnavailableError, handleError } from '@kb-labs/sdk';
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

import { buildServices, loadConfig } from '../../src/platform';
import askCommand from '../../src/cli/commands/ask';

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
    mockHooks.useConfig.mockResolvedValue({});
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

  // case: S-016.1
  it('throws typed AdapterUnavailableError when vectorStore or embeddings is missing', () => {
    mockHooks.useVectorStore.mockReturnValue(undefined);
    let caught: unknown;
    try {
      buildServices();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AdapterUnavailableError);
    expect(caught).toMatchObject({ slot: 'vectorStore', reason: 'not-configured' });
    expect(handleError(caught)).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_NOT_CONFIGURED',
        cause: expect.stringContaining('vectorStore'),
        details: expect.objectContaining({
          service: 'vectorStore',
          command: expect.stringContaining('kb marketplace bind vectorStore'),
        }),
      },
    });

    mockHooks.useVectorStore.mockReturnValue(makeTestServices().vectorStore);
    mockHooks.useEmbeddings.mockReturnValue(undefined);
    try {
      buildServices();
      expect.unreachable('expected embeddings AdapterUnavailableError');
    } catch (err) {
      expect(err).toBeInstanceOf(AdapterUnavailableError);
      expect(handleError(err)).toMatchObject({
        ok: false,
        error: {
          code: 'KB_ADAPTER_NOT_CONFIGURED',
          cause: expect.stringContaining('embeddings'),
          details: expect.objectContaining({
            service: 'embeddings',
            command: expect.stringContaining('kb marketplace bind embeddings'),
          }),
        },
      });
    }
  });

  // case: S-016.1
  it('loads config explicitly from the mind configSection', async () => {
    mockHooks.useConfig.mockResolvedValue({ defaultIndex: 'docs' });
    const cfg = await loadConfig();
    expect(mockHooks.useConfig).toHaveBeenCalledWith('mind');
    expect(cfg.defaultIndex).toBe('docs');
  });

  // case: S-016.6
  it('reports typed missing llm adapter error on ask even when vectorStore and embeddings are absent', async () => {
    mockHooks.useVectorStore.mockReturnValue(undefined);
    mockHooks.useEmbeddings.mockReturnValue(undefined);
    mockHooks.useLLM.mockReturnValue(undefined);

    const res = await askCommand.execute(
      { host: 'cli', cwd: process.cwd() } as Parameters<typeof askCommand.execute>[0],
      {
        flags: {
          text: 'explain the plugin system',
          index: undefined,
          mode: undefined,
          snippet: undefined,
          format: undefined,
          agent: true,
          json: false,
        },
        argv: [],
      },
    );

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_ADAPTER_NOT_CONFIGURED',
        details: expect.objectContaining({
          service: 'llm',
          command: expect.stringContaining('kb marketplace bind llm'),
        }),
      },
    });
  });
});
