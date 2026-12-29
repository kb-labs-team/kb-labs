import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { withTransientEventBus } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { PlatformServices } from '@kb-labs/plugin-contracts';
import { WorkerPoolBackend } from '../backends/worker-pool/backend.js';
import { UnixSocketPlatformTransportFactory } from '../platform-transport/unix-socket-factory.js';
import type { ExecutionRequest } from '../types.js';

const workerScript = fileURLToPath(new URL('../../dist/backends/worker-pool/worker-script.js', import.meta.url));
const request: ExecutionRequest = {
  executionId: 'rest-background',
  pluginRoot: fileURLToPath(new URL('./fixtures', import.meta.url)),
  handlerRef: './worker-rest-continuation.js',
  input: {}, timeoutMs: 8_000,
  descriptor: {
    hostType: 'rest', pluginId: 'agent', pluginVersion: '1.0.0', requestId: 'agent-run',
    tenantId: 'test', projectId: 'project', userId: 'user', mode: 'secured',
    permissions: { platform: { llm: true, events: { publish: ['transient.agents.session.*'], subscribe: [] } } },
    hostContext: { host: 'rest', method: 'POST', path: '/run', requestId: 'agent-run', traceId: 'trace', securedMode: true },
  },
};

// case: S-469.4
it('acknowledges the run but keeps its worker and governed IPC session until nested work settles', async () => {
  let complete!: () => void;
  const gate = new Promise<void>(resolve => { complete = resolve; });
  const publish = vi.fn(async () => {});
  const platform = {
    logger: new NoOpLogger(), getAdapter: () => undefined,
    eventBus: { publish, subscribe: () => () => {} },
    llm: { complete: async () => { await gate; return { content: '923' }; } },
  } as unknown as PlatformServices;
  const received = vi.fn(async () => {});
  const unsubscribe = withTransientEventBus(platform.eventBus).subscribe('transient.agents.session.test', received);
  const transport = new UnixSocketPlatformTransportFactory();
  const end = vi.spyOn(transport, 'endExecution');
  const backend = new WorkerPoolBackend({
    platform, workerScript, platformTransport: transport, min: 1, max: 1, healthCheckIntervalMs: 60_000,
  });
  try {
    await backend.start();
    const response = await backend.execute(request);
    expect(response).toMatchObject({ ok: true, data: { status: 'started' } });
    expect(end).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    const begin = vi.spyOn(transport, 'beginExecution');
    const next = backend.execute({
      ...request, executionId: 'rest-next', handlerRef: './named-handler-fixture.js#createSessionHandler',
    });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(begin).not.toHaveBeenCalled();
    complete();
    await expect(next).resolves.toMatchObject({ ok: true, data: { sessionId: 'named-export-session' } });
    expect(end).toHaveBeenCalledTimes(2);
    expect(received).toHaveBeenCalledWith('923');
    expect(publish).not.toHaveBeenCalled();
  } finally {
    complete();
    unsubscribe();
    await backend.shutdown();
  }
}, 15_000);

// case: S-469.4
it.each(['timeout', 'abort'])('revokes an acknowledged run on %s and cancels pending host work', async reason => {
  let signal: AbortSignal | undefined;
  const platform = {
    logger: new NoOpLogger(), getAdapter: () => undefined,
    llm: {
      complete: (_text: string, options: { signal: AbortSignal }) => {
        signal = options.signal;
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
  } as unknown as PlatformServices;
  const transport = new UnixSocketPlatformTransportFactory();
  const end = vi.spyOn(transport, 'endExecution');
  const controller = new AbortController();
  const backend = new WorkerPoolBackend({
    platform, workerScript, platformTransport: transport, min: 1, max: 1, healthCheckIntervalMs: 60_000,
  });
  try {
    await backend.start();
    const response = await backend.execute({
      ...request, timeoutMs: reason === 'timeout' ? 1500 : 8000,
    }, { signal: controller.signal });
    expect(response).toMatchObject({ ok: true, data: { status: 'started' } });
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(end).not.toHaveBeenCalled();
    if (reason === 'abort') { controller.abort(); }
    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { timeout: 3500 });
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    await backend.shutdown();
  }
}, 15_000);
