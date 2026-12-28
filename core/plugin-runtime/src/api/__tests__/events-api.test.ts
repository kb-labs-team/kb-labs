import { describe, expect, it, vi } from 'vitest';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import {
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_REQUEST_KEY_LENGTH,
  ValidationError,
  type PublishDomainEventResult,
} from '@kb-labs/plugin-contracts';
import {
  EVENT_PUBLISHER_UNAVAILABLE_CODE,
  EventPublisherUnavailableError,
  createEventsAPI,
  createNoopEventsAPI,
  type DomainEventPublisherFn,
} from '../events.js';
import { createPluginAPI } from '../index.js';

function makeNestedObject(depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = { leaf: true };
  for (let i = 1; i < depth; i += 1) {
    current = { nested: current };
  }
  return current;
}

describe('EventsAPI', () => {
  it('preserves legacy emit() prefixing behavior', async () => {
    const emitter = vi.fn(async () => {});
    const events = createEventsAPI({ pluginId: '@acme/orders', emitter });

    await events.emit('order.created', { id: 'ord-1' });
    expect(emitter).toHaveBeenCalledWith('@acme/orders:order.created', { id: 'ord-1' });

    const noop = createNoopEventsAPI();
    await expect(noop.emit('ignored', { ok: true })).resolves.toBeUndefined();
  });

  it('fails closed with KB_EVENT_PUBLISHER_UNAVAILABLE when domainPublisher is absent or noop', async () => {
    const validInput = {
      type: 'acme.orders.created',
      version: 1,
      requestKey: 'req-1',
      data: { orderId: 'ord-1' },
    };

    const events = createEventsAPI({ pluginId: '@acme/orders', emitter: vi.fn(async () => {}) });
    await expect(events.publish(validInput)).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof EventPublisherUnavailableError &&
        error.code === EVENT_PUBLISHER_UNAVAILABLE_CODE
      );
    });

    const noop = createNoopEventsAPI();
    await expect(noop.publish(validInput)).rejects.toMatchObject({
      code: 'KB_EVENT_PUBLISHER_UNAVAILABLE',
    });
  });

  it('forwards valid domain events to domainPublisher and returns durable acknowledgement', async () => {
    const ack: PublishDomainEventResult = {
      status: 'accepted',
      eventId: 'evt_123',
      correlationId: 'corr_456',
    };
    const domainPublisher = vi.fn<DomainEventPublisherFn>(async () => ack);
    const events = createEventsAPI({
      pluginId: '@acme/orders',
      emitter: vi.fn(async () => {}),
      domainPublisher,
    });

    const input = {
      type: 'acme.orders.created',
      version: 2,
      requestKey: 'req-accepted-1',
      subject: 'order:ord-1',
      correlationId: 'corr_456',
      data: makeNestedObject(16),
    };

    await expect(events.publish(input)).resolves.toEqual(ack);
    expect(domainPublisher).toHaveBeenCalledWith(input);

    const duplicateAck: PublishDomainEventResult = {
      status: 'duplicate',
      eventId: 'evt_123',
      correlationId: 'corr_456',
    };
    domainPublisher.mockResolvedValueOnce(duplicateAck);
    await expect(events.publish(input)).resolves.toEqual(duplicateAck);
  });

  it('validates type, version, requestKey, plain object data, depth, circularity, and payload size', async () => {
    const domainPublisher = vi.fn<DomainEventPublisherFn>(async () => ({
      status: 'accepted',
      eventId: 'evt_never',
      correlationId: 'corr_never',
    }));
    const events = createEventsAPI({
      pluginId: '@acme/orders',
      emitter: vi.fn(async () => {}),
      domainPublisher,
    });

    const base = {
      type: 'acme.orders.created',
      version: 1,
      requestKey: 'req-1',
      data: { ok: true } as Record<string, unknown>,
    };

    await expect(events.publish({ ...base, type: '' })).rejects.toThrow(ValidationError);
    await expect(events.publish({ ...base, type: 'acme.orders.*' })).rejects.toThrow(ValidationError);
    await expect(events.publish({ ...base, version: 0 })).rejects.toThrow(ValidationError);
    await expect(events.publish({ ...base, version: 1.5 })).rejects.toThrow(ValidationError);
    await expect(events.publish({ ...base, requestKey: '   ' })).rejects.toThrow(ValidationError);
    await expect(
      events.publish({ ...base, requestKey: 'k'.repeat(MAX_EVENT_REQUEST_KEY_LENGTH + 1) }),
    ).rejects.toThrow(ValidationError);

    await expect(
      events.publish({ ...base, data: new Date() as unknown as Record<string, unknown> }),
    ).rejects.toThrow(ValidationError);
    await expect(
      events.publish({ ...base, data: ['not-object'] as unknown as Record<string, unknown> }),
    ).rejects.toThrow(ValidationError);
    await expect(events.publish({ ...base, data: { bad: Number.NaN } })).rejects.toThrow(ValidationError);

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    await expect(events.publish({ ...base, data: circular })).rejects.toThrow(ValidationError);

    await expect(events.publish({ ...base, data: makeNestedObject(17) })).rejects.toThrow(ValidationError);

    await expect(
      events.publish({ ...base, data: { payload: 'x'.repeat(MAX_EVENT_PAYLOAD_BYTES) } }),
    ).rejects.toThrow(ValidationError);

    expect(domainPublisher).not.toHaveBeenCalled();
  });

  it('wires domainEventPublisher through createPluginAPI even when legacy eventEmitter is omitted', async () => {
    const ack: PublishDomainEventResult = {
      status: 'accepted',
      eventId: 'evt_wired',
      correlationId: 'corr_wired',
    };
    const domainEventPublisher = vi.fn<DomainEventPublisherFn>(async () => ack);

    const api = createPluginAPI({
      pluginId: '@acme/orders',
      cwd: '/tmp',
      outdir: '/tmp/out',
      permissions: {},
      cache: new InMemoryCache(),
      cleanupStack: [],
      domainEventPublisher,
    });

    await expect(api.events.emit('legacy', { ignored: true })).resolves.toBeUndefined();
    await expect(
      api.events.publish({
        type: 'acme.orders.created',
        version: 1,
        requestKey: 'req-wired-1',
        data: { orderId: 'ord-9' },
      }),
    ).resolves.toEqual(ack);
    expect(domainEventPublisher).toHaveBeenCalledTimes(1);
  });
});
