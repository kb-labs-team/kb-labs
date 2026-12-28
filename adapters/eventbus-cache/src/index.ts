/**
 * @module @kb-labs/adapters-eventbus-cache
 * EventBus adapter using ICache for persistent event storage.
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-eventbus-cache';
 * import { MemoryCache } from '@kb-labs/sdk/adapters';
 *
 * // When loaded by platform, deps are injected automatically.
 * // For manual usage:
 * const cache = new MemoryCache();
 * const eventBus = createAdapter(
 *   { pollIntervalMs: 500, eventTtlMs: 3600000 },
 *   { cache }
 * );
 *
 * // Subscribe to events
 * const unsubscribe = eventBus.subscribe('user.created', async (event) => {
 *   console.log('User created:', event);
 * });
 *
 * // Publish event
 * await eventBus.publish('user.created', { id: '123', name: 'Alice' });
 *
 * // Cleanup
 * unsubscribe();
 * eventBus.disconnect();
 * ```
 */

import { randomUUID } from 'node:crypto';
import type { IEventBus, ICache, EventHandler, Unsubscribe } from '@kb-labs/sdk/adapters';
import type { CacheEventBusConfig, StoredEvent, Subscription, CacheEventBusDeps } from './types.js';

// Re-export manifest and types
export { manifest } from './manifest.js';
export type { CacheEventBusConfig, StoredEvent, CacheEventBusDeps } from './types.js';

/**
 * EventBus implementation using ICache for persistent storage.
 *
 * Features:
 * - Persistent events survive restarts (if cache is persistent)
 * - Distributed across processes (if cache is Redis)
 * - Automatic cleanup of old events via TTL
 * - Polling-based subscription mechanism
 */
const DEFAULT_MAX_SEEN_IDS = 10_000;
const CLEANUP_BATCH_SIZE = 50;
const MAX_DELIVERY_ATTEMPTS = 3;

function boundSet(set: Set<string>, maxSize: number): void {
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) {break;}
    set.delete(oldest);
  }
}

function boundMap<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {break;}
    map.delete(oldest);
  }
}

export class CacheEventBusAdapter implements IEventBus {
  private readonly cache: ICache;
  private readonly config: Required<CacheEventBusConfig>;
  private readonly subscriptions = new Map<string, Subscription>();
  private publishSequence = 0;

  constructor(cache: ICache, config: CacheEventBusConfig = {}) {
    const pollIntervalMs = config.pollIntervalMs ?? 1000;
    const eventTtlMs = config.eventTtlMs ?? 86400000; // 24 hours
    if (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError(`pollIntervalMs must be a finite number > 0 (received ${String(pollIntervalMs)})`);
    }
    if (typeof eventTtlMs !== 'number' || !Number.isFinite(eventTtlMs) || eventTtlMs < 0) {
      throw new RangeError(`eventTtlMs must be a finite number >= 0 (received ${String(eventTtlMs)})`);
    }
    this.cache = cache;
    this.config = {
      pollIntervalMs,
      eventTtlMs,
      keyPrefix: config.keyPrefix ?? 'eventbus:',
    };
  }

  /**
   * Publish an event to a topic.
   * Events are stored in a sorted set with timestamp as score.
   */
  async publish<T>(topic: string, event: T): Promise<void> {
    // ZSETs sort equal scores by member. Prefix the serialized member with an
    // adapter-local sequence so same-millisecond writes from this publisher
    // retain call order instead of being ordered by the random event UUID.
    const storedEvent: StoredEvent<T> = {
      sequence: String(++this.publishSequence).padStart(16, '0'),
      id: randomUUID(),
      topic,
      data: event,
      timestamp: Date.now(),
    };

    const key = `${this.config.keyPrefix}${topic}`;

    // Add to sorted set with timestamp as score
    await this.cache.zadd(key, storedEvent.timestamp, JSON.stringify(storedEvent));
  }

  /**
   * Subscribe to events on a topic.
   * Uses polling to check for new events at configurable intervals.
   */
  subscribe<T>(topic: string, handler: EventHandler<T>): Unsubscribe {
    const subscriberId = randomUUID();
    const key = `${this.config.keyPrefix}${topic}`;

    const subscription: Subscription = {
      topic,
      handler: handler as (event: unknown) => Promise<void>,
      timer: null,
      subscriberId,
      lastTimestamp: Date.now(),
      seenIds: new Set(),
      failedAttempts: new Map(),
      inFlight: false,
      active: true,
    };

    // Polling function
    const poll = async (): Promise<void> => {
      if (!subscription.active || subscription.inFlight) {
        return;
      }
      subscription.inFlight = true;
      try {
        const now = Date.now();

        // Get events from lastTimestamp (inclusive) to catch events with same ms timestamp
        const events = await this.cache.zrangebyscore(
          key,
          subscription.lastTimestamp,
          now
        );

        if (!subscription.active) {
          return;
        }

        let maxTimestamp = subscription.lastTimestamp;
        let blockedByFailure = false;

        // Process events sequentially to preserve order.
        for (const eventJson of events) {
          if (!subscription.active) {
            return;
          }

          let storedEvent: StoredEvent<T>;
          try {
            storedEvent = JSON.parse(eventJson) as StoredEvent<T>;
          } catch (err) {
            console.error(`[CacheEventBus] Parse error for topic "${topic}":`, err);
            continue;
          }

          // Skip already-delivered events (dedup by ID)
          if (subscription.seenIds.has(storedEvent.id)) {
            if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
              maxTimestamp = storedEvent.timestamp;
            }
            continue;
          }

          try {
            await handler(storedEvent.data);
            if (!subscription.active) {
              return;
            }
            subscription.failedAttempts.delete(storedEvent.id);
            subscription.seenIds.add(storedEvent.id);
            boundSet(subscription.seenIds, DEFAULT_MAX_SEEN_IDS);

            if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
              maxTimestamp = storedEvent.timestamp;
            }
          } catch (err) {
            const attempts = (subscription.failedAttempts.get(storedEvent.id) ?? 0) + 1;
            subscription.failedAttempts.set(storedEvent.id, attempts);
            boundMap(subscription.failedAttempts, DEFAULT_MAX_SEEN_IDS);
            console.error(
              `[CacheEventBus] Handler error for topic "${topic}" (attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}):`,
              err,
            );
            if (attempts >= MAX_DELIVERY_ATTEMPTS) {
              subscription.failedAttempts.delete(storedEvent.id);
              subscription.seenIds.add(storedEvent.id);
              boundSet(subscription.seenIds, DEFAULT_MAX_SEEN_IDS);
              if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
                maxTimestamp = storedEvent.timestamp;
              }
            } else {
              // Hold cursor before this event so a subsequent poll can retry it.
              blockedByFailure = true;
            }
          }
        }

        // Advance cursor — purge seenIds only for timestamps strictly before maxTimestamp,
        // preserving already-delivered events at or after maxTimestamp (e.g. A ok, B failed, C ok).
        if (maxTimestamp > subscription.lastTimestamp) {
          const preservedIds = new Set<string>();
          for (const eventJson of events) {
            try {
              const ev = JSON.parse(eventJson) as StoredEvent<T>;
              if (
                ev.timestamp >= maxTimestamp &&
                !subscription.failedAttempts.has(ev.id) &&
                (ev.timestamp === maxTimestamp || subscription.seenIds.has(ev.id))
              ) {
                preservedIds.add(ev.id);
              }
            } catch { /* ignore parse errors */ }
          }
          subscription.seenIds.clear();
          for (const id of preservedIds) {
            subscription.seenIds.add(id);
            boundSet(subscription.seenIds, DEFAULT_MAX_SEEN_IDS);
          }
          subscription.lastTimestamp = maxTimestamp;
        }

        if (!subscription.active) {
          return;
        }

        // Cleanup old events (older than TTL)
        await this.cleanupOldEvents(key, () => subscription.active);
      } catch (err) {
        console.error(`[CacheEventBus] Poll error for topic "${topic}":`, err);
      } finally {
        subscription.inFlight = false;
      }
    };

    // Start polling timer
    subscription.timer = setInterval(() => void poll(), this.config.pollIntervalMs);
    subscription.timer.unref?.();
    this.subscriptions.set(subscriberId, subscription);

    // Return unsubscribe function
    return () => {
      const sub = this.subscriptions.get(subscriberId);
      if (sub) {
        sub.active = false;
        if (sub.timer) {
          clearInterval(sub.timer);
          sub.timer = null;
        }
      }
      this.subscriptions.delete(subscriberId);
    };
  }

  /**
   * Remove events older than TTL from a topic in bounded batches.
   */
  private async cleanupOldEvents(key: string, isActive: () => boolean): Promise<void> {
    if (!isActive()) {
      return;
    }
    const cutoff = Date.now() - this.config.eventTtlMs;
    const oldEvents = await this.cache.zrangebyscore(key, 0, cutoff);

    for (let i = 0; i < oldEvents.length; i += CLEANUP_BATCH_SIZE) {
      if (!isActive()) {
        return;
      }
      const batch = oldEvents.slice(i, i + CLEANUP_BATCH_SIZE);
      await Promise.all(batch.map(oldEvent => this.cache.zrem(key, oldEvent)));
    }
  }

  /**
   * Stop all subscriptions and cleanup.
   * Call this on shutdown to prevent memory leaks.
   */
  disconnect(): void {
    for (const sub of this.subscriptions.values()) {
      sub.active = false;
      if (sub.timer) {
        clearInterval(sub.timer);
        sub.timer = null;
      }
    }
    this.subscriptions.clear();
  }

  /** Alias for disconnect(). */
  dispose(): void {
    this.disconnect();
  }

  /**
   * Get the number of active subscriptions (for testing/debugging).
   */
  get subscriptionCount(): number {
    return this.subscriptions.size;
  }
}

/**
 * Factory function for adapter loading.
 * Called by initPlatform() when loading adapters from config.
 *
 * @param config - EventBus configuration
 * @param deps - Required dependencies (cache)
 * @returns CacheEventBusAdapter instance
 */
export function createAdapter(
  config: CacheEventBusConfig = {},
  deps: CacheEventBusDeps,
): CacheEventBusAdapter {
  return new CacheEventBusAdapter(deps.cache, config);
}

// Default export for direct import
export default createAdapter;
