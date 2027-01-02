import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpObservabilitySource } from '../http-observability-source.js';

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.OPEN;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  close = vi.fn(() => {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  });
  addEventListener = vi.fn();

  constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
  }
}

describe('HttpObservabilitySource SSE navigation cleanup', () => {
  const originalEventSource = globalThis.EventSource;
  const listeners = new Map<string, Set<EventListener>>();

  beforeEach(() => {
    FakeEventSource.instances = [];
    listeners.clear();
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    const mockWindow = {
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!listeners.has(type)) { listeners.set(type, new Set()); }
        listeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        listeners.get(type)?.delete(cb);
      }),
    };
    vi.stubGlobal('window', mockWindow);
  });

  afterEach(() => {
    globalThis.EventSource = originalEventSource;
    vi.unstubAllGlobals();
  });

  it('closes EventSource and suppresses onError on pagehide and removes listeners on cleanup', () => {
    const source = new HttpObservabilitySource({
      get: vi.fn(),
      post: vi.fn(),
      getGatewayBaseUrl: () => 'http://localhost:4000',
    } as never, 'prj_test');
    const onError = vi.fn();

    const cleanup = source.subscribeToLogs(vi.fn(), onError);
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0]!;
    expect(listeners.get('pagehide')?.size).toBe(1);
    expect(listeners.get('beforeunload')?.size).toBe(1);

    for (const cb of listeners.get('pagehide') ?? []) {
      cb(new Event('pagehide'));
    }
    expect(es.close).toHaveBeenCalledTimes(1);

    // Errors fired after navigation abort must be suppressed.
    es.onerror?.();
    expect(onError).not.toHaveBeenCalled();

    cleanup();
    expect(listeners.get('pagehide')?.size).toBe(0);
    expect(listeners.get('beforeunload')?.size).toBe(0);
  });
});
