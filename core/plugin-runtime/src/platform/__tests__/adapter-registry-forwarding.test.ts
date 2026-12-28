import { Readable } from 'node:stream';
import { describe, it, expect, vi } from 'vitest';
import type {
  CacheAdapter,
  EmbeddingsAdapter,
  LLMAdapter,
  StorageAdapter,
} from '@kb-labs/plugin-contracts';
import {
  wrapCache,
  wrapEmbeddings,
  wrapLlm,
  wrapStorage,
} from '../adapter-registry.js';
import type { MiddlewareContext } from '../middleware.js';

function makeContext(
  platformPermissions: NonNullable<MiddlewareContext['permissions']['platform']>,
  scoped = false,
): MiddlewareContext {
  return {
    pluginId: '@kb-labs/test-plugin',
    permissions: { platform: platformPermissions },
    lifecycle: { onReady: () => {}, onDispose: () => {}, on: () => {} },
    ...(scoped
      ? {
          scope: {
            tenantId: 'tenant-a',
            projectId: 'project-1',
            mode: 'local' as const,
            actorType: 'plugin' as const,
            principalId: '@kb-labs/test-plugin',
            userId: 'user-1',
          },
        }
      : {}),
  };
}

describe('adapter-registry extended method forwarding', () => {
  it('wrapLlm forwards getProtocolCapabilities, stream, and chatWithTools', async () => {
    const getProtocolCapabilities = vi.fn(() => ({
      cache: { supported: true, protocol: 'auto_prefix' as const, scopes: ['prefix' as const] },
      stream: { supported: true },
    }));
    const chatWithTools = vi.fn(async () => ({
      content: 'tool-ok',
      usage: { promptTokens: 1, completionTokens: 2 },
      model: 'gpt-allowed',
    }));
    const raw: LLMAdapter = {
      complete: vi.fn(async () => ({
        content: 'ok',
        usage: { promptTokens: 1, completionTokens: 1 },
        model: 'gpt-allowed',
      })),
      async *stream() {
        yield 'tok';
      },
      getProtocolCapabilities,
      chatWithTools,
    };

    const wrapped = wrapLlm(raw, makeContext({ llm: { models: ['gpt-allowed'] } }));
    expect(wrapped.getProtocolCapabilities?.({ model: 'gpt-allowed' })).toEqual({
      cache: { supported: true, protocol: 'auto_prefix', scopes: ['prefix'] },
      stream: { supported: true },
    });
    expect(getProtocolCapabilities).toHaveBeenCalledWith({ model: 'gpt-allowed' });

    const toolRes = await wrapped.chatWithTools?.([], { tools: [] });
    expect(toolRes?.content).toBe('tool-ok');
    expect(chatWithTools).toHaveBeenCalledWith([], { tools: [], model: 'gpt-allowed' });
  });

  it('wrapEmbeddings forwards embedWithUsage and embedBatchWithUsage', async () => {
    const raw: EmbeddingsAdapter = {
      dimensions: 4,
      getDimensions: async () => 4,
      embed: async () => [0, 0, 0, 1],
      embedBatch: async () => [[0, 0, 0, 1]],
      embedWithUsage: vi.fn(async () => ({ vectors: [[1, 2, 3, 4]], model: 'm', totalTokens: 3 })),
      embedBatchWithUsage: vi.fn(async () => ({ vectors: [[1, 2, 3, 4]], model: 'm', totalTokens: 6 })),
    };

    const wrapped = wrapEmbeddings(raw, makeContext({ embeddings: true }));
    expect(await wrapped.embedWithUsage?.('a')).toEqual({ vectors: [[1, 2, 3, 4]], model: 'm', totalTokens: 3 });
    expect(await wrapped.embedBatchWithUsage?.(['a', 'b'])).toEqual({ vectors: [[1, 2, 3, 4]], model: 'm', totalTokens: 6 });
    expect(raw.embedWithUsage).toHaveBeenCalledWith('a');
    expect(raw.embedBatchWithUsage).toHaveBeenCalledWith(['a', 'b']);
  });

  it('wrapCache forwards atomic CAS methods with scope prefixes', async () => {
    const raw: CacheAdapter = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      zadd: vi.fn(async () => {}),
      zrangebyscore: vi.fn(async () => []),
      zrem: vi.fn(async () => {}),
      setIfNotExists: vi.fn(async () => true),
      refreshIfEquals: vi.fn(async () => true),
      deleteIfEquals: vi.fn(async () => true),
      replaceIfEquals: vi.fn(async () => true),
    };

    const wrapped = wrapCache(raw, makeContext({ cache: true }, true));
    expect(await wrapped.refreshIfEquals?.('lease:1', 'owner-a', 5000)).toBe(true);
    expect(await wrapped.deleteIfEquals?.('lease:1', 'owner-a')).toBe(true);
    expect(await wrapped.replaceIfEquals?.('lease:1', 'owner-a', 'owner-b', 5000)).toBe(true);

    const refreshKey = vi.mocked(raw.refreshIfEquals!).mock.calls[0]![0];
    const deleteKey = vi.mocked(raw.deleteIfEquals!).mock.calls[0]![0];
    const replaceKey = vi.mocked(raw.replaceIfEquals!).mock.calls[0]![0];
    expect(refreshKey).toContain('tenant-a');
    expect(refreshKey).toMatch(/lease:1$/);
    expect(deleteKey).toBe(refreshKey);
    expect(replaceKey).toBe(refreshKey);
  });

  it('wrapStorage forwards extended methods with path checks and scope prefix stripping', async () => {
    let seenPrefix = '';
    const raw: StorageAdapter = {
      read: vi.fn(async () => Buffer.from('ok')),
      write: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      exists: vi.fn(async () => true),
      list: vi.fn(async () => []),
      writeIfNotExists: vi.fn(async () => true),
      stat: vi.fn(async (p) => ({ path: p, size: 2, lastModified: '2026-01-01T00:00:00.000Z' })),
      copy: vi.fn(async () => {}),
      move: vi.fn(async () => {}),
      listWithMetadata: vi.fn(async (prefix) => {
        seenPrefix = prefix;
        return [
          { path: `${prefix}a.txt`, size: 1, lastModified: '2026-01-01T00:00:00.000Z' },
          { path: 'other-tenant/secret.txt', size: 9, lastModified: '2026-01-01T00:00:00.000Z' },
        ];
      }),
      readStream: vi.fn(async () => Readable.from(['stream-ok'])),
      writeStream: vi.fn(async () => {}),
    };

    const wrapped = wrapStorage(raw, makeContext({ storage: { paths: ['docs'] } }, true));
    expect(await wrapped.writeIfNotExists?.('docs/a.txt', 'hi')).toBe(true);
    const meta = await wrapped.stat?.('docs/a.txt');
    expect(meta?.path).toBe('docs/a.txt');

    const listed = await wrapped.listWithMetadata?.('docs/');
    expect(seenPrefix).toMatch(/docs\/$/);
    expect(listed).toEqual([
      { path: 'docs/a.txt', size: 1, lastModified: '2026-01-01T00:00:00.000Z' },
    ]);

    await wrapped.copy?.('docs/a.txt', 'docs/b.txt');
    await wrapped.move?.('docs/b.txt', 'docs/c.txt');
    expect(await wrapped.readStream?.('docs/a.txt')).not.toBeNull();
    await wrapped.writeStream?.('docs/d.txt', Readable.from(['x']));

    await expect(wrapped.stat?.('private/secret.txt')).rejects.toThrow(/not allowed/);
    await expect(wrapped.copy?.('docs/a.txt', 'private/out.txt')).rejects.toThrow(/not allowed/);
    await expect(wrapped.readStream?.('../escape.txt')).rejects.toThrow(/traversal/);
  });
});
