/**
 * @module @kb-labs/adapters-eventbus-cache/manifest
 * Adapter manifest for Cache-backed EventBus.
 */

import type { AdapterManifest } from '@kb-labs/sdk/adapters';

/**
 * Adapter manifest for Cache-backed EventBus.
 */
export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: '1.0.0',
  id: 'eventbus-cache',
  name: 'Cache-backed EventBus',
  version: '2.123.0',
  description: 'EventBus using ICache for persistent event storage with polling-based subscriptions',
  author: 'KB Labs Team',
  license: 'KBPL-1.1',
  type: 'core',
  implements: 'IEventBus',
  networkRequired: false,
  defaultFor: { eventBus: [] },
  requires: {
    adapters: [{ id: 'cache', alias: 'cache' }],
    platform: '>= 1.0.0',
  },
  capabilities: {
    custom: {
      persistence: true,
      distributed: true,
      ttl: true,
      polling: true,
    },
  },
  configSchema: {
    pollIntervalMs: {
      type: 'number',
      default: 1000,
      description: 'Polling interval in milliseconds',
    },
    maxPollBackoffMs: {
      type: 'number',
      default: 30000,
      description: 'Maximum polling backoff interval during cache outages in milliseconds',
    },
    cleanupIntervalMs: {
      type: 'number',
      default: 60000,
      description: 'Interval between expired-event cleanup sweeps per topic in milliseconds',
    },
    eventTtlMs: {
      type: 'number',
      default: 86400000,
      description: 'Event TTL in milliseconds (default: 24 hours)',
    },
    keyPrefix: {
      type: 'string',
      default: 'eventbus:',
      description: 'Prefix for all cache keys',
    },
  },
};
