/**
 * IPC operation declarations for adapter contracts.
 *
 * TypeScript interfaces disappear at runtime, so a proxy/server pair needs a
 * checked operation inventory of its own. `defineIPCOperations<T>()` is
 * exhaustive: adding a method to `T` fails compilation until its wire mode is
 * deliberately declared here.
 */

import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { AdapterType } from '@kb-labs/core-platform/serializable';
import type {
  ICache,
  IConfig,
  IDocumentDatabase,
  IInvoke,
  IKVStore,
  INotifier,
  IVectorStore,
  IWebSocketHostOperations,
} from '@kb-labs/core-platform/adapters';
import type { ITransport } from '../transport/transport.js';
import type { IAnalyticsReadHost, IActivityHost } from '@kb-labs/core-platform';
import { AnalyticsReadHostProxy } from '../proxy/analytics-read-host-proxy.js';
import { ActivityHostProxy } from '../proxy/activity-host-proxy.js';
import { McpProxy } from '../proxy/mcp-proxy.js';
import { createDocumentDatabaseProxy } from '../proxy/document-database-proxy.js';
import { createKVStoreProxy } from '../proxy/kv-store-proxy.js';
import { createCacheProxy } from '../proxy/cache-proxy.js';
import { createConfigProxy } from '../proxy/config-proxy.js';
import { createVectorStoreProxy } from '../proxy/vector-store-proxy.js';
import { createInvokeProxy } from '../proxy/invoke-proxy.js';
import { createNotifierProxy } from '../proxy/notifier-proxy.js';
import { WebSocketProxy } from '../proxy/websocket-proxy.js';

export type IPCOperationMode = 'unary' | 'stream' | 'interactive' | 'local';

export type IPCMethodNames<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof T] & string;

export type IPCOperationMap<T> = {
  [K in IPCMethodNames<T>]-?: IPCOperationMode;
};

function defineIPCOperations<T>() {
  return <const TOperations extends IPCOperationMap<T>>(
    operations: TOperations,
  ): TOperations => operations;
}

/** Complete wire inventory for `IDocumentDatabase`. */
export const documentDatabaseIPCOperations = defineIPCOperations<IDocumentDatabase>()({
  find: 'unary',
  findStream: 'stream',
  findById: 'unary',
  count: 'unary',
  insertOne: 'unary',
  insertMany: 'unary',
  updateOne: 'unary',
  updateMany: 'unary',
  updateById: 'unary',
  deleteMany: 'unary',
  deleteById: 'unary',
  bulkWrite: 'unary',
  transaction: 'interactive',
  ensureCollection: 'unary',
  ping: 'unary',
  close: 'unary',
});

export type DocumentDatabaseIPCOperation = keyof typeof documentDatabaseIPCOperations;

/** Complete wire inventory for `IKVStore`. */
export const kvStoreIPCOperations = defineIPCOperations<IKVStore>()({
  get: 'unary',
  getMany: 'unary',
  set: 'unary',
  setMany: 'unary',
  setIfNotExists: 'unary',
  delete: 'unary',
  exists: 'unary',
  cas: 'unary',
  incr: 'unary',
  ttl: 'unary',
  expire: 'unary',
  persist: 'unary',
  scan: 'stream',
  ping: 'unary',
  close: 'unary',
});

export type KVStoreIPCOperation = keyof typeof kvStoreIPCOperations;

/** Complete wire inventory for `ICache`. */
export const cacheIPCOperations = defineIPCOperations<ICache>()({
  get: 'unary',
  set: 'unary',
  delete: 'unary',
  clear: 'unary',
  zadd: 'unary',
  zrangebyscore: 'unary',
  zrem: 'unary',
  zremrangebyscore: 'unary',
  setIfNotExists: 'unary',
  refreshIfEquals: 'unary',
  deleteIfEquals: 'unary',
  replaceIfEquals: 'unary',
});

export type CacheIPCOperation = keyof typeof cacheIPCOperations;

/** Complete wire inventory for `IConfig`. */
export const configIPCOperations = defineIPCOperations<IConfig>()({
  getConfig: 'unary',
  getRawConfig: 'unary',
});

export type ConfigIPCOperation = keyof typeof configIPCOperations;

/** Complete wire inventory for `IVectorStore`. */
export const vectorStoreIPCOperations = defineIPCOperations<IVectorStore>()({
  search: 'unary',
  upsert: 'unary',
  delete: 'unary',
  count: 'unary',
  get: 'unary',
  query: 'unary',
});

export type VectorStoreIPCOperation = keyof typeof vectorStoreIPCOperations;

/** Complete wire inventory for `IInvoke`. */
export const invokeIPCOperations = defineIPCOperations<IInvoke>()({
  call: 'unary',
  isAvailable: 'unary',
});

export type InvokeIPCOperation = keyof typeof invokeIPCOperations;

/** Complete wire inventory for `INotifier` (`subscribe` is host-only). */
export const notifierIPCOperations = defineIPCOperations<INotifier>()({
  notify: 'unary',
  subscribe: 'local',
});

export type NotifierIPCOperation = keyof typeof notifierIPCOperations;

/** Complete wire inventory for host WebSocket operations. */
export const websocketIPCOperations = defineIPCOperations<IWebSocketHostOperations>()({
  send: 'unary',
  broadcast: 'unary',
  sendTo: 'unary',
  close: 'unary',
  getConnectionId: 'unary',
});

export type WebSocketIPCOperation = keyof typeof websocketIPCOperations;

type LegacyAdapterSlot =
  | 'logger'
  | 'analytics'
  | 'llm'
  | 'embeddings'
  | 'storage'
  | 'eventBus'
  | 'artifacts'
  | 'processExecutor';

type RemoteAdapterPolicy<T> = {
  mode: 'ipc';
  adapter: AdapterType;
  operations: IPCOperationMap<NonNullable<T>>;
  proxy: (transport: ITransport) => NonNullable<T>;
};

type MigrationAdapterPolicy = {
  mode: 'migration';
  adapter: AdapterType;
  reason: string;
};

type LocalOnlyAdapterPolicy = {
  mode: 'local-only';
  reason: string;
};

type AdapterTransportPolicy<K extends keyof IPlatformAdapters> =
  K extends LegacyAdapterSlot
    ? RemoteAdapterPolicy<IPlatformAdapters[K]> | MigrationAdapterPolicy | LocalOnlyAdapterPolicy
    : RemoteAdapterPolicy<IPlatformAdapters[K]> | LocalOnlyAdapterPolicy;

type PlatformAdapterTransportPolicy = {
  [K in keyof IPlatformAdapters]-?: AdapterTransportPolicy<K>;
};

/**
 * Mandatory transport decision for every platform adapter slot.
 *
 * This is deliberately exhaustive over `IPlatformAdapters`: adding a slot
 * cannot compile until its author chooses IPC with a complete operation map,
 * or records a local-only reason. `migration` is available only to the slots
 * that predate this registry; future slots cannot use it as an escape hatch.
 */
export const platformAdapterTransportPolicy = {
  activity: {
    mode: 'local-only',
    reason: 'Activity is bound to the execution scope by the plugin runtime.',
  },
  mcp: {
    mode: 'ipc',
    adapter: 'mcp',
    operations: defineIPCOperations<import('@kb-labs/core-platform').IMcpClient>()({
      listServers: 'unary',
      searchTools: 'unary',
      callTool: 'unary',
      proposeChange: 'unary',
      acquireRunnerLease: 'unary',
      revokeRunnerLease: 'unary',
    }),
    proxy: (transport) => new McpProxy(transport),
  },
  analyticsReadHost: {
    mode: 'ipc', adapter: 'analyticsReadHost',
    operations: defineIPCOperations<IAnalyticsReadHost>()({ getDailyStats: 'unary', getEvents: 'unary', getStats: 'unary', getEventTypeStats: 'unary' }),
    proxy: (transport) => new AnalyticsReadHostProxy(transport),
  },
  activityHost: {
    mode: 'ipc',
    adapter: 'activityHost',
    operations: defineIPCOperations<IActivityHost>()({ call: 'unary' }),
    proxy: (transport) => new ActivityHostProxy(transport),
  },
  logger: {
    mode: 'migration',
    adapter: 'logger',
    reason: 'LoggerProxy is wired but still has fire-and-forget delivery semantics.',
  },
  analytics: {
    mode: 'migration',
    adapter: 'analytics',
    reason: 'Optional read and source-management operations need a capability-aware IPC design.',
  },
  vectorStore: {
    mode: 'ipc',
    adapter: 'vectorStore',
    operations: vectorStoreIPCOperations,
    proxy: createVectorStoreProxy,
  },
  llm: {
    mode: 'migration',
    adapter: 'llm',
    reason: 'Streaming currently degrades to a completion over IPC.',
  },
  embeddings: {
    mode: 'migration',
    adapter: 'embeddings',
    reason: 'The dimensions property requires out-of-band initialization in the proxy.',
  },
  cache: {
    mode: 'ipc',
    adapter: 'cache',
    operations: cacheIPCOperations,
    proxy: createCacheProxy,
  },
  config: {
    mode: 'ipc',
    adapter: 'config',
    operations: configIPCOperations,
    proxy: createConfigProxy,
  },
  storage: {
    mode: 'migration',
    adapter: 'storage',
    reason: 'Node streams are not serializable over the current IPC protocol.',
  },
  eventBus: {
    mode: 'migration',
    adapter: 'eventBus',
    reason: 'Subscriptions use a dedicated push-message protocol.',
  },
  invoke: {
    mode: 'ipc',
    adapter: 'invoke',
    operations: invokeIPCOperations,
    proxy: createInvokeProxy,
  },
  documentDatabase: {
    mode: 'ipc',
    adapter: 'database.document',
    operations: documentDatabaseIPCOperations,
    proxy: createDocumentDatabaseProxy,
  },
  kvStore: {
    mode: 'ipc',
    adapter: 'database.kv',
    operations: kvStoreIPCOperations,
    proxy: createKVStoreProxy,
  },
  logs: {
    mode: 'local-only',
    reason: 'Log queries are intentionally unavailable to worker processes.',
  },
  artifacts: {
    mode: 'migration',
    adapter: 'artifacts',
    reason: 'Artifacts have a wire route but no worker proxy yet.',
  },
  snapshotManager: {
    mode: 'local-only',
    reason: 'Snapshot lifecycle is owned by the execution host.',
  },
  notifier: {
    mode: 'ipc',
    adapter: 'notifier' as unknown as AdapterType,
    operations: notifierIPCOperations,
    proxy: createNotifierProxy,
  },
  processExecutor: {
    mode: 'local-only',
    reason: 'Process execution runs locally inside the child or container boundary and is never proxied to the host.',
  },
  websocket: {
    mode: 'ipc',
    adapter: 'websocket',
    operations: websocketIPCOperations,
    proxy: (transport) => new WebSocketProxy(transport),
  },
  serviceTransport: {
    mode: 'local-only',
    reason: 'Service transport is a platform-internal adapter and never enters plugin context.',
  },
} satisfies PlatformAdapterTransportPolicy;
