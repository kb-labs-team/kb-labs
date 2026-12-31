/**
 * @module @kb-labs/adapters-eventbus-cache/types
 * Type definitions for Cache-backed EventBus adapter.
 */

import type { ICache, ILogger } from '@kb-labs/sdk/adapters';

/**
 * Dependencies for Cache-backed EventBus adapter.
 * Matches manifest.requires.adapters: [{ id: 'cache', alias: 'cache' }]
 */
export interface CacheEventBusDeps {
  cache: ICache;
  logger?: ILogger;
}

/**
 * Configuration for Cache-backed EventBus adapter.
 */
export interface CacheEventBusConfig {
  /** Polling interval in milliseconds (default: 1000) */
  pollIntervalMs?: number;
  /** Maximum idle poll interval during empty polls in milliseconds (default: max(pollIntervalMs, 5000)) */
  maxIdlePollIntervalMs?: number;
  /** Maximum poll backoff interval during cache outages in milliseconds (default: 30000) */
  maxPollBackoffMs?: number;
  /** Interval between expired-event cleanup sweeps per topic in milliseconds (default: 60000) */
  cleanupIntervalMs?: number;
  /** Event TTL in milliseconds (default: 24 hours) */
  eventTtlMs?: number;
  /** Maximum retained events per topic (default: 1000; 0 disables count-based trimming) */
  maxEventsPerTopic?: number;
  /** Key prefix for cache keys (default: "eventbus:") */
  keyPrefix?: string;
}

/**
 * Stored event structure in cache.
 */
export interface StoredEvent<T = unknown> {
  /** Process-monotonic ordering key (placed first so JSON string tie-breaks preserve publish order). */
  mono?: string;
  /** Adapter-local ordering key for events written with an equal timestamp. */
  sequence?: string;
  /** Unique event ID */
  id: string;
  /** Event topic */
  topic: string;
  /** Event payload */
  data: T;
  /** Event timestamp (ms since epoch) */
  timestamp: number;
}

/**
 * Internal subscription tracking.
 */
export interface Subscription {
  /** Topic name */
  topic: string;
  /** Event handler function */
  handler: (event: unknown) => Promise<void>;
  /** Unique subscriber ID */
  subscriberId: string;
  /** Last processed event timestamp */
  lastTimestamp: number;
  /** IDs and timestamps of events already delivered (for dedup at or after lastTimestamp) */
  seenIds: Map<string, number>;
  /** Retry counts and timestamps for events whose handler threw */
  failedAttempts: Map<string, { attempts: number; timestamp: number }>;
  /** Event IDs currently queued or being delivered to this subscriber */
  pendingIds: Set<string>;
  /** Per-subscriber serialized delivery queue */
  deliveryQueue: Array<StoredEvent<unknown>>;
  /** Whether this subscriber is currently draining deliveryQueue */
  delivering: boolean;
  /** Whether the subscription is still active */
  active: boolean;
}
