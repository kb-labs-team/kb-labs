import { PassThrough } from 'node:stream';
import type { EventEmitter as NodeEventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { IPlatformAdapters, LLMToolCallOptions } from '@kb-labs/core-platform';
import { LLMProxy, createStdioChannel, StdioPlatformServer, StdioTransport, UnixSocketServer, UnixSocketTransport } from '../index.js';

describe.each(['stdio', 'unix'] as const)('LLM answer deltas over %s IPC', (kind) => {
  // case: S-364.19
  it('delivers deltas before completion, isolates concurrent calls, and preserves final results', async () => {
    const releases = new Map<string, () => void>();
    const provider = vi.fn(async (messages: Array<{ content: string }>, options: LLMToolCallOptions) => {
      const name = messages[0]!.content;
      expect(options).not.toHaveProperty('streamId');
      options.onTextDelta?.(name + ':first');
      await new Promise<void>((resolve) => { releases.set(name, resolve); });
      options.onTextDelta?.(name + ':last');
      return { content: name + ':first' + name + ':last' };
    });
    const platform = { llm: { chatWithTools: provider }, logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as IPlatformAdapters;
    const inbound = new PassThrough();
    const outbound = new PassThrough();
    const childChannel = createStdioChannel(outbound, inbound);
    const hostChannel = createStdioChannel(inbound, outbound);
    const socketPath = join(tmpdir(), 'kb-delta-' + randomUUID() + '.sock');
    const unix = kind === 'unix' ? new UnixSocketServer(platform, { socketPath }) : undefined;
    if (unix) { await unix.start(); }
    const stdio = kind === 'stdio' ? new StdioPlatformServer(hostChannel, platform) : undefined;
    const transport = kind === 'unix'
      ? new UnixSocketTransport({ socketPath, autoReconnect: false })
      : new StdioTransport(childChannel);
    const proxy = new LLMProxy(transport);
    const first: string[] = [];
    const second: string[] = [];
    try {
      const a = proxy.chatWithTools([{ role: 'user', content: 'a' }], { tools: [], onTextDelta: (chunk) => first.push(chunk) });
      const b = proxy.chatWithTools([{ role: 'user', content: 'b' }], { tools: [], onTextDelta: (chunk) => second.push(chunk) });
      await vi.waitFor(() => {
        expect(first).toEqual(['a:first']);
        expect(second).toEqual(['b:first']);
      }, { timeout: 1000 });
      releases.get('b')!();
      await expect(b).resolves.toMatchObject({ content: 'b:firstb:last' });
      expect(first).toEqual(['a:first']);
      releases.get('a')!();
      await expect(a).resolves.toMatchObject({ content: 'a:firsta:last' });
      expect(first).toEqual(['a:first', 'a:last']);
      expect(second).toEqual(['b:first', 'b:last']);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      for (const release of releases.values()) { release(); }
      await transport.close();
      await stdio?.close();
      await unix?.close();
      childChannel.close();
      hostChannel.close();
      inbound.destroy();
      outbound.destroy();
    }
  });
});

// case: S-364.19
it('forwards answer deltas over the worker-pool child IPC channel', async () => {
  const { EventEmitter } = await import('node:events');
  const { ChildIPCServer, IPCTransport } = await import('../index.js');
  const child = new EventEmitter();
  Object.defineProperty(child, 'connected', { value: true });
  const processSend = Object.getOwnPropertyDescriptor(process, 'send');
  const processEmitter = process as NodeEventEmitter;
  Object.assign(child, { send: (message: unknown) => { queueMicrotask(() => processEmitter.emit('message', message)); return true; } });
  Object.defineProperty(process, 'send', { configurable: true, value: (message: unknown) => { child.emit('message', message); return true; } });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const platform = { llm: { chatWithTools: async (_messages: unknown, options: LLMToolCallOptions) => {
    options.onTextDelta?.('first');
    await gate;
    return { content: 'first' };
  } } } as unknown as IPlatformAdapters;
  const server = new ChildIPCServer(platform, child as unknown as import('node:child_process').ChildProcess);
  const transport = new IPCTransport();
  server.start();
  try {
    const chunks: string[] = [];
    const result = new LLMProxy(transport).chatWithTools([], { tools: [], onTextDelta: chunk => chunks.push(chunk) });
    void result.catch(() => {});
    await vi.waitFor(() => expect(chunks).toEqual(['first']));
    release();
    await expect(result).resolves.toMatchObject({ content: 'first' });
  } finally {
    release();
    await transport.close();
    server.stop();
    if (processSend) { Object.defineProperty(process, 'send', processSend); }
    else { Reflect.deleteProperty(process, 'send'); }
  }
});
