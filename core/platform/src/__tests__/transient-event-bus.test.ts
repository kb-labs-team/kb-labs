import { describe, expect, it, vi } from 'vitest';
import { InMemoryEventBus } from '../inmemory/adapters/event-bus.js';
import { withTransientEventBus } from '../transient-event-bus.js';

describe('transient event bus', () => {
  // case: S-364.25
  it('shares transient topics in the host and releases listeners without persisting payloads', async () => {
    const configured = new InMemoryEventBus();
    const publish = vi.spyOn(configured, 'publish');
    const first = withTransientEventBus(configured);
    const second = withTransientEventBus(configured);
    const receive = vi.fn(async (_event: unknown) => {});
    const stop = first.subscribe('transient.test.session', receive);
    await second.publish('transient.test.session', 'hello');
    expect(receive).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    stop();
    await second.publish('transient.test.session', 'later');
    expect(receive).toHaveBeenCalledOnce();
    await second.publish('ordinary.topic', 'normal');
    expect(publish).toHaveBeenCalledWith('ordinary.topic', 'normal');
  });
});
