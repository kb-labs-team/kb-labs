import { describe, expect, it } from 'vitest';
import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { AdapterType } from '@kb-labs/core-platform/serializable';
import {
  documentDatabaseIPCOperations,
  kvStoreIPCOperations,
  platformAdapterTransportPolicy,
} from '../ipc/adapter-contract.js';
import { IPC_ADAPTER_ROUTES, resolveIPCAdapter, resolveIPCMethod } from '../ipc/adapter-route.js';
import { DocumentDatabaseProxy } from '../proxy/document-database-proxy.js';
import { KVStoreProxy } from '../proxy/kv-store-proxy.js';
import { CacheProxy } from '../proxy/cache-proxy.js';
import { createProxyPlatform } from '../proxy/create-proxy-platform.js';
import type { ITransport } from '../transport/transport.js';

const transport: ITransport = {
  send: async () => {
    throw new Error('The contract-surface test must not send IPC calls');
  },
  sendMessage: () => {},
  onPushMessage: () => () => {},
  close: async () => {},
  isClosed: () => false,
};

const proxyMethods = (proxy: object): string[] => {
  return Object.getOwnPropertyNames(Object.getPrototypeOf(proxy))
    .filter((name) => name !== 'constructor' && typeof Reflect.get(proxy, name) === 'function')
    .sort();
};

describe('IPC adapter contract inventory', () => {
  it('keeps every inventory-enforced adapter proxy aligned with its operation map', () => {
    for (const policy of Object.values(platformAdapterTransportPolicy)) {
      if (policy.mode !== 'ipc') { continue; }

      expect(proxyMethods(policy.proxy(transport))).toEqual(
        Object.keys(policy.operations).sort(),
      );
    }
  });

  it('installs every inventory-enforced proxy into the worker platform', () => {
    const platform = createProxyPlatform({ transport });

    for (const [slot, policy] of Object.entries(platformAdapterTransportPolicy)) {
      if (policy.mode !== 'ipc') { continue; }

      const adapter = platform[slot as keyof IPlatformAdapters];
      expect(adapter).toBeDefined();
      expect(proxyMethods(adapter as object)).toEqual(Object.keys(policy.operations).sort());
    }
  });

  it('keeps every document-database operation present on the proxy', () => {
    expect(proxyMethods(new DocumentDatabaseProxy(transport))).toEqual(
      Object.keys(documentDatabaseIPCOperations).sort(),
    );
  });

  it('keeps every KV-store operation present on the proxy', () => {
    expect(proxyMethods(new KVStoreProxy(transport))).toEqual(
      Object.keys(kvStoreIPCOperations).sort(),
    );
  });

  it('declares non-unary operations explicitly instead of silently treating them as RPC', () => {
    expect(documentDatabaseIPCOperations.findStream).toBe('stream');
    expect(documentDatabaseIPCOperations.transaction).toBe('interactive');
    expect(kvStoreIPCOperations.scan).toBe('stream');
  });
});

describe('IPC adapter routes', () => {
  it('resolves every wire adapter through the canonical route map', () => {
    const adapters = Object.fromEntries(
      Object.keys(IPC_ADAPTER_ROUTES).map((adapterType) => [adapterType, { adapterType }]),
    ) as Record<AdapterType, { adapterType: string }>;

    const platform = {
      activityHost: adapters.activityHost,
      analyticsReadHost: adapters.analyticsReadHost,
      vectorStore: adapters.vectorStore,
      cache: adapters.cache,
      config: adapters.config,
      llm: adapters.llm,
      embeddings: adapters.embeddings,
      storage: adapters.storage,
      logger: adapters.logger,
      analytics: adapters.analytics,
      eventBus: adapters.eventBus,
      invoke: adapters.invoke,
      artifacts: adapters.artifacts,
      documentDatabase: adapters['database.document'],
      kvStore: adapters['database.kv'],
      websocket: adapters.websocket,
      mcp: adapters.mcp,
      notifier: (adapters as Record<string, { adapterType: string }>).notifier,
    } as unknown as IPlatformAdapters;

    for (const adapterType of Object.keys(IPC_ADAPTER_ROUTES) as AdapterType[]) {
      expect(resolveIPCAdapter(platform, adapterType)).toBe(adapters[adapterType]);
    }
  });

  it('limits analytics wire calls to publication methods and the governed read endpoint', () => {
    const analytics = { track: () => {}, identify: () => {}, flush: () => {}, getEvents: () => {}, getDailyStats: () => {} };
    expect(resolveIPCMethod('analytics', analytics, 'track')).toBe(analytics.track);
    expect(() => resolveIPCMethod('analytics', analytics, 'getEvents')).toThrow();
    expect(() => resolveIPCMethod('analytics', analytics, 'getDailyStats')).toThrow();
    expect(() => resolveIPCMethod('analytics', analytics, 'setSource')).toThrow();
    expect(resolveIPCMethod('analyticsReadHost', analytics, 'getEvents')).toBe(analytics.getEvents);
    expect(() => resolveIPCMethod('analyticsReadHost', analytics, 'setSource')).toThrow();
  });

  it('refuses processExecutor over IPC because it is local-only', () => {
    const platform = { processExecutor: undefined } as unknown as IPlatformAdapters;

    expect(() => resolveIPCAdapter(platform, 'processExecutor')).toThrow(
      "Adapter 'processExecutor' is not exposed over IPC",
    );
  });

  it('omits processExecutor from createProxyPlatform', () => {
    const platform = createProxyPlatform({ transport });
    expect(platform.processExecutor).toBeUndefined();
  });

  it('maps unsupported remote cache zremrangebyscore to UnsupportedCacheOperationError without masking real errors', async () => {
    const unsupportedTransport: ITransport = {
      ...transport,
      send: async () => ({
        version: 1,
        type: 'adapter:response',
        requestId: '1',
        error: {
          __type: 'Error',
          name: 'Error',
          message: "Method 'zremrangebyscore' not found on adapter 'cache'",
        },
      }),
    };
    const unsupportedProxy = new CacheProxy(unsupportedTransport);
    await expect(unsupportedProxy.zremrangebyscore('events:t', 0, 100)).rejects.toMatchObject({
      name: 'UnsupportedCacheOperationError',
    });

    const unexposedTransport: ITransport = {
      ...transport,
      send: async () => ({
        version: 1,
        type: 'adapter:response',
        requestId: '1b',
        error: {
          __type: 'Error',
          name: 'Error',
          message: "Method 'zremrangebyscore' is not exposed on adapter 'cache'",
        },
      }),
    };
    const unexposedProxy = new CacheProxy(unexposedTransport);
    await expect(unexposedProxy.zremrangebyscore('events:t', 0, 100)).rejects.toMatchObject({
      name: 'UnsupportedCacheOperationError',
    });

    const transientTransport: ITransport = {
      ...transport,
      send: async () => ({
        version: 1,
        type: 'adapter:response',
        requestId: '2',
        error: {
          __type: 'Error',
          name: 'Error',
          message: 'broker connection reset',
        },
      }),
    };
    const transientProxy = new CacheProxy(transientTransport);
    await expect(transientProxy.zremrangebyscore('events:t', 0, 100)).rejects.toThrow(
      'broker connection reset',
    );
  });
});
