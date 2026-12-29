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
  /** Maximum poll backoff interval during cache outages in milliseconds (default: 30000) */
  maxPollBackoffMs?: number;
  /** Interval between expired-event cleanup sweeps per topic in milliseconds (default: 60000) */
  cleanupIntervalMs?: number;
  /** Event TTL in milliseconds (default: 24 hours) */
  eventTtlMs?: number;
  /** Key prefix for cache keys (default: "eventbus:") */
  keyPrefix?: string;
}

/**
 * Stored event structure in cache.
 */
export interface StoredEvent<T = unknown> {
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
  /** Polling timer reference */
  timer: ReturnType<typeof setTimeout> | null;
  /** Unique subscriber ID */
  subscriberId: string;
  /** Last processed event timestamp */
  lastTimestamp: number;
  /** IDs of events already delivered (for dedup within same timestamp) */
  seenIds: Set<string>;
  /** Retry counts for events whose handler threw */
  failedAttempts: Map<string, number>;
  /** Whether a poll cycle is currently executing for this subscriber */
  inFlight: boolean;
  /** Whether the subscription is still active */
  active: boolean;
  /** Consecutive poll errors for exponential backoff */
  consecutiveErrors: number;
  /** Timestamp when current poll outage began */
  outageStartedAt: number | null;
  /** Suppressed poll error log count during current outage */
  suppressedPollErrors: number;
  /** Timestamp of last emitted poll warning */
  lastPollWarnAt: number;
}
