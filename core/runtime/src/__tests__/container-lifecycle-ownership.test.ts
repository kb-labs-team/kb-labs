import { describe, expect, it, vi } from 'vitest';
import type { IEventBus, IVectorStore } from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import { PlatformContainer } from '../container.js';

describe('PlatformContainer owned resource shutdown', () => {
  it('closes raw eventBus, replaced vectorStore wrapper target, and resourceBroker exactly once in reverse order', async () => {
    const order: string[] = [];
    const container = new PlatformContainer();

    const rawEventBus: IEventBus & { dispose: () => Promise<void> } = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
      dispose: vi.fn(async () => { order.push('eventBus'); }),
    };
    const rawVectorStore: IVectorStore & { close: () => Promise<void> } = {
      search: vi.fn(async () => []),
      upsert: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      count: vi.fn(async () => 0),
      close: vi.fn(async () => { order.push('vectorStore'); }),
    };
    const wrappedVectorStore: IVectorStore = {
      search: vi.fn(async () => []),
      upsert: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      count: vi.fn(async () => 0),
    };
    const broker = {
      shutdown: vi.fn(async () => { order.push('resourceBroker'); }),
    } as unknown as IResourceBroker;

    container.setAdapter('eventBus', rawEventBus);
    container.setAdapter('vectorStore', rawVectorStore);
    // Simulate assemblyHook replacing rawVectorStore with a wrapper lacking close().
    container.setAdapter('vectorStore', wrappedVectorStore);
    container.initResourceBroker(broker);

    await container.shutdown();

    expect(rawEventBus.dispose).toHaveBeenCalledTimes(1);
    expect(rawVectorStore.close).toHaveBeenCalledTimes(1);
    expect(broker.shutdown).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['resourceBroker', 'vectorStore', 'eventBus']);
  });
});
