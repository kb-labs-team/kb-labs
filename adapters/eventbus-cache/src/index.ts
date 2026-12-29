/**
 * @module @kb-labs/adapters-eventbus-cache
 * EventBus adapter using ICache for persistent event storage.
 */

import { randomUUID } from 'node:crypto';
import type { IEventBus, ICache, ILogger, EventHandler, Unsubscribe } from '@kb-labs/sdk/adapters';
import type { CacheEventBusConfig, StoredEvent, Subscription, CacheEventBusDeps } from './types.js';

// Re-export manifest and types
export { manifest } from './manifest.js';
export type { CacheEventBusConfig, StoredEvent, CacheEventBusDeps } from './types.js';

const DEFAULT_MAX_SEEN_IDS = 10_000;
const CLEANUP_BATCH_SIZE = 50;
const MAX_DELIVERY_ATTEMPTS = 3;
const DEFAULT_CLEANUP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_POLL_BACKOFF_MS = 30_000;
const WARN_RATE_LIMIT_MS = 30_000;
const MAX_BACKOFF_JITTER_RATIO = 0.2;

interface TopicCleanupState {
  nextAllowedAt: number;
  consecutiveErrors: number;
  inFlight: boolean;
}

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

function errorSummary(err: unknown): string {
  if (err instanceof Error) {
    return err.message || err.name;
  }
  return String(err);
}

function computeBackoffDelay(baseMs: number, maxMs: number, consecutiveErrors: number): number {
  const exponent = Math.min(Math.max(0, consecutiveErrors - 1), 10);
  const raw = Math.min(maxMs, baseMs * (2 ** exponent));
  const jitter = Math.floor(raw * MAX_BACKOFF_JITTER_RATIO * Math.random());
  return Math.min(maxMs, raw + jitter);
}

export class CacheEventBusAdapter implements IEventBus {
  private readonly cache: ICache;
  private readonly logger?: ILogger;
  private readonly config: Required<CacheEventBusConfig>;
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly cleanupByTopic = new Map<string, TopicCleanupState>();
  private nativeRangeDeleteUnsupported = false;
  private publishSequence = 0;

  constructor(cache: ICache, config: CacheEventBusConfig = {}, logger?: ILogger) {
    const pollIntervalMs = config.pollIntervalMs ?? 1000;
    const maxPollBackoffMs = config.maxPollBackoffMs ?? Math.max(pollIntervalMs, DEFAULT_MAX_POLL_BACKOFF_MS);
    const cleanupIntervalMs = config.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    const eventTtlMs = config.eventTtlMs ?? 86400000; // 24 hours
    if (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError(`pollIntervalMs must be a finite number > 0 (received ${String(pollIntervalMs)})`);
    }
    if (typeof maxPollBackoffMs !== 'number' || !Number.isFinite(maxPollBackoffMs) || maxPollBackoffMs < pollIntervalMs) {
      throw new RangeError(`maxPollBackoffMs must be a finite number >= pollIntervalMs (received ${String(maxPollBackoffMs)})`);
    }
    if (typeof cleanupIntervalMs !== 'number' || !Number.isFinite(cleanupIntervalMs) || cleanupIntervalMs <= 0) {
      throw new RangeError(`cleanupIntervalMs must be a finite number > 0 (received ${String(cleanupIntervalMs)})`);
    }
    if (typeof eventTtlMs !== 'number' || !Number.isFinite(eventTtlMs) || eventTtlMs < 0) {
      throw new RangeError(`eventTtlMs must be a finite number >= 0 (received ${String(eventTtlMs)})`);
    }
    this.cache = cache;
    this.logger = logger;
    this.config = {
      pollIntervalMs,
      maxPollBackoffMs,
      cleanupIntervalMs,
      eventTtlMs,
      keyPrefix: config.keyPrefix ?? 'eventbus:',
    };
  }

  /**
   * Publish an event to a topic.
   * Events are stored in a sorted set with timestamp as score.
   */
  async publish<T>(topic: string, event: T): Promise<void> {
    const storedEvent: StoredEvent<T> = {
      sequence: String(++this.publishSequence).padStart(16, '0'),
      id: randomUUID(),
      topic,
      data: event,
      timestamp: Date.now(),
    };

    const key = `${this.config.keyPrefix}${topic}`;
    await this.cache.zadd(key, storedEvent.timestamp, JSON.stringify(storedEvent));
  }

  /**
   * Subscribe to events on a topic.
   * Uses self-rescheduling polling with exponential backoff and coordinated cleanup.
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
      consecutiveErrors: 0,
      outageStartedAt: null,
      suppressedPollErrors: 0,
      lastPollWarnAt: 0,
    };

    const scheduleNext = (delayMs: number): void => {
      if (!subscription.active) {
        return;
      }
      if (subscription.timer) {
        clearTimeout(subscription.timer);
      }
      subscription.timer = setTimeout(() => {
        subscription.timer = null;
        void poll();
      }, delayMs);
      subscription.timer.unref?.();
    };

    const poll = async (): Promise<void> => {
      if (!subscription.active || subscription.inFlight) {
        return;
      }
      subscription.inFlight = true;
      let nextDelayMs = this.config.pollIntervalMs;

      try {
        const now = Date.now();
        const events = await this.cache.zrangebyscore(
          key,
          subscription.lastTimestamp,
          now,
        );

        if (!subscription.active) {
          return;
        }

        if (subscription.consecutiveErrors > 0) {
          const outageDurationMs = subscription.outageStartedAt === null
            ? 0
            : now - subscription.outageStartedAt;
          this.logInfo(`[CacheEventBus] Polling recovered for topic "${topic}"`, {
            topic,
            outageDurationMs,
            suppressedErrors: subscription.suppressedPollErrors,
            attempts: subscription.consecutiveErrors,
          });
          subscription.consecutiveErrors = 0;
          subscription.outageStartedAt = null;
          subscription.suppressedPollErrors = 0;
          subscription.lastPollWarnAt = 0;
        }

        let maxTimestamp = subscription.lastTimestamp;
        let blockedByFailure = false;

        for (const eventJson of events) {
          if (!subscription.active) {
            return;
          }

          let storedEvent: StoredEvent<T>;
          try {
            storedEvent = JSON.parse(eventJson) as StoredEvent<T>;
          } catch (err) {
            this.logWarn(`[CacheEventBus] Parse error for topic "${topic}"`, {
              topic,
              error: errorSummary(err),
            });
            continue;
          }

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
            this.logWarn(
              `[CacheEventBus] Handler error for topic "${topic}" (attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS})`,
              { topic, eventId: storedEvent.id, attempts, error: errorSummary(err) },
            );
            if (attempts >= MAX_DELIVERY_ATTEMPTS) {
              subscription.failedAttempts.delete(storedEvent.id);
              subscription.seenIds.add(storedEvent.id);
              boundSet(subscription.seenIds, DEFAULT_MAX_SEEN_IDS);
              if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
                maxTimestamp = storedEvent.timestamp;
              }
            } else {
              blockedByFailure = true;
            }
          }
        }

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

        await this.maybeCleanupTopic(topic, key, () => subscription.active);
      } catch (err) {
        const now = Date.now();
        subscription.consecutiveErrors++;
        if (subscription.outageStartedAt === null) {
          subscription.outageStartedAt = now;
        }
        nextDelayMs = computeBackoffDelay(
          this.config.pollIntervalMs,
          this.config.maxPollBackoffMs,
          subscription.consecutiveErrors,
        );
        if (subscription.lastPollWarnAt === 0 || now - subscription.lastPollWarnAt >= WARN_RATE_LIMIT_MS) {
          const suppressed = subscription.suppressedPollErrors;
          subscription.suppressedPollErrors = 0;
          subscription.lastPollWarnAt = now;
          this.logWarn(`[CacheEventBus] Poll error for topic "${topic}"`, {
            topic,
            consecutiveErrors: subscription.consecutiveErrors,
            retryInMs: nextDelayMs,
            suppressedErrors: suppressed,
            error: errorSummary(err),
          });
        } else {
          subscription.suppressedPollErrors++;
        }
      } finally {
        subscription.inFlight = false;
        scheduleNext(nextDelayMs);
      }
    };

    this.subscriptions.set(subscriberId, subscription);
    scheduleNext(this.config.pollIntervalMs);

    return () => {
      const sub = this.subscriptions.get(subscriberId);
      if (sub) {
        sub.active = false;
        if (sub.timer) {
          clearTimeout(sub.timer);
          sub.timer = null;
        }
      }
      this.subscriptions.delete(subscriberId);
    };
  }

  /**
   * Coordinate TTL cleanup per topic with its own schedule and failure backoff.
   * Prefers native `zremrangebyscore` when supported, falling back to bounded `zrem` batches.
   */
  private async maybeCleanupTopic(
    topic: string,
    key: string,
    isActive: () => boolean,
  ): Promise<void> {
    if (!isActive()) {
      return;
    }
    const now = Date.now();
    let state = this.cleanupByTopic.get(topic);
    if (!state) {
      state = { nextAllowedAt: 0, consecutiveErrors: 0, inFlight: false };
      this.cleanupByTopic.set(topic, state);
    }
    if (state.inFlight || now < state.nextAllowedAt) {
      return;
    }

    state.inFlight = true;
    try {
      const cutoff = now - this.config.eventTtlMs;
      if (!this.nativeRangeDeleteUnsupported && typeof this.cache.zremrangebyscore === 'function') {
        try {
          await this.cache.zremrangebyscore(key, 0, cutoff);
        } catch (err) {
          if (err instanceof Error && err.name === 'UnsupportedCacheOperationError') {
            this.nativeRangeDeleteUnsupported = true;
            this.logInfo('[CacheEventBus] Remote cache lacks zremrangebyscore; falling back to bounded zrem batches', {
              topic,
            });
            await this.cleanupTopicWithBoundedZrem(key, cutoff, isActive);
          } else {
            throw err;
          }
        }
      } else {
        await this.cleanupTopicWithBoundedZrem(key, cutoff, isActive);
      }
      state.consecutiveErrors = 0;
      state.nextAllowedAt = Date.now() + this.config.cleanupIntervalMs;
    } catch (err) {
      state.consecutiveErrors++;
      const retryMs = computeBackoffDelay(
        this.config.cleanupIntervalMs,
        Math.max(this.config.cleanupIntervalMs, this.config.maxPollBackoffMs),
        state.consecutiveErrors,
      );
      state.nextAllowedAt = Date.now() + retryMs;
      this.logWarn(`[CacheEventBus] Cleanup error for topic "${topic}"`, {
        topic,
        consecutiveErrors: state.consecutiveErrors,
        retryInMs: retryMs,
        error: errorSummary(err),
      });
    } finally {
      state.inFlight = false;
    }
  }

  private async cleanupTopicWithBoundedZrem(
    key: string,
    cutoff: number,
    isActive: () => boolean,
  ): Promise<void> {
    const oldEvents = await this.cache.zrangebyscore(key, 0, cutoff);
    for (let i = 0; i < oldEvents.length; i += CLEANUP_BATCH_SIZE) {
      if (!isActive()) {
        return;
      }
      const batch = oldEvents.slice(i, i + CLEANUP_BATCH_SIZE);
      await Promise.all(batch.map(oldEvent => this.cache.zrem(key, oldEvent)));
    }
  }

  private logInfo(message: string, meta?: Record<string, unknown>): void {
    this.logger?.info(message, meta);
  }

  private logWarn(message: string, meta?: Record<string, unknown>): void {
    this.logger?.warn(message, meta);
  }

  disconnect(): void {
    for (const sub of this.subscriptions.values()) {
      sub.active = false;
      if (sub.timer) {
        clearTimeout(sub.timer);
        sub.timer = null;
      }
    }
    this.subscriptions.clear();
    this.cleanupByTopic.clear();
  }

  dispose(): void {
    this.disconnect();
  }

  get subscriptionCount(): number {
    return this.subscriptions.size;
  }
}

export function createAdapter(
  config: CacheEventBusConfig = {},
  deps: CacheEventBusDeps,
): CacheEventBusAdapter {
  return new CacheEventBusAdapter(deps.cache, config, deps.logger);
}

export default createAdapter;
