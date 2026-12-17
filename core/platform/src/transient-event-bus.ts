import type { EventHandler, IEventBus } from './adapters/event-bus.js';

/** Topics under this prefix are delivered only within the host process and are never persisted. */
export function isTransientEventTopic(topic: unknown): topic is string {
  return typeof topic === 'string' && topic.startsWith('transient.');
}

const key = Symbol.for('kb.platform.transient-event-bus');
type Handlers = Map<string, Set<EventHandler<unknown>>>;

function handlers(): Handlers {
  const global = globalThis as unknown as Record<symbol, unknown>;
  if (!global[key]) { global[key] = new Map<string, Set<EventHandler<unknown>>>(); }
  return global[key] as Handlers;
}

/** Route explicitly transient topics to the host-local bus, preserving the configured bus for other topics. */
export function withTransientEventBus(base: IEventBus): IEventBus {
  return {
    async publish<T>(topic: string, event: T): Promise<void> {
      if (!isTransientEventTopic(topic)) { return base.publish(topic, event); }
      const listeners = [...(handlers().get(topic) ?? [])];
      await Promise.all(listeners.map(listener => listener(event)));
    },
    subscribe<T>(topic: string, handler: EventHandler<T>): () => void {
      if (!isTransientEventTopic(topic)) { return base.subscribe(topic, handler); }
      const topics = handlers();
      const listeners = topics.get(topic) ?? new Set<EventHandler<unknown>>();
      topics.set(topic, listeners);
      const listener = handler as EventHandler<unknown>;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && topics.get(topic) === listeners) { topics.delete(topic); }
      };
    },
  };
}
