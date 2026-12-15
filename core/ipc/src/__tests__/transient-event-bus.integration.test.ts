import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import { UnixSocketServer } from '../ipc/unix-socket-server.js';
import { UnixSocketTransport } from '../transport/unix-socket-transport.js';
import { EventBusProxy } from '../proxy/event-bus-proxy.js';

// case: S-364.25
it('delivers transient events between cold Unix workers without persisting them', async () => {
  const configured = new InMemoryEventBus();
  const publish = vi.spyOn(configured, 'publish');
  const platform = {
    eventBus: configured,
    logger: { debug() {}, warn() {}, error() {} },
  } as unknown as IPlatformAdapters;
  const socketPath = join(tmpdir(), 'kb-test-' + randomUUID() + '.sock');
  const server = new UnixSocketServer(platform, { socketPath });
  await server.start();
  const readerTransport = new UnixSocketTransport({ socketPath, autoReconnect: false });
  const writerTransport = new UnixSocketTransport({ socketPath, autoReconnect: false });
  const reader = new EventBusProxy(readerTransport);
  const writer = new EventBusProxy(writerTransport);
  const received = vi.fn(async (_event: unknown) => {});
  try {
    const stop = reader.subscribe('transient.test.session', received);
    // A call on the same connection fences its earlier subscription.
    await reader.publish('transient.test.fence', {});
    await writer.publish('transient.test.session', { text: 'first' });
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ text: 'first' }));
    expect(publish).not.toHaveBeenCalled();
    stop();
    await reader.publish('transient.test.fence', {});
    await writer.publish('transient.test.session', { text: 'second' });
    expect(received).toHaveBeenCalledTimes(1);
    await writer.publish('ordinary.topic', { value: 1 });
    expect(publish).toHaveBeenCalledWith('ordinary.topic', { value: 1 });
  } finally {
    reader.dispose();
    writer.dispose();
    await readerTransport.close();
    await writerTransport.close();
    await server.close();
  }
});
