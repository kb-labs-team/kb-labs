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
const DEFAULT_MAX_IDLE_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_POLL_BACKOFF_MS = 30_000;
const DEFAULT_MAX_EVENTS_PER_TOPIC = 1_000;
const WARN_RATE_LIMIT_MS = 30_000;
const MAX_BACKOFF_JITTER_RATIO = 0.2;
const MAX_CLEANUP_PASSES = 4;
const MAX_SHARED_CARDINALITY_TOPICS = 4_096;

let lastMonoNs = 0n;

function nextMonoOrder(): string {
  const nowNs = process.hrtime.bigint();
  lastMonoNs = nowNs > lastMonoNs ? nowNs : lastMonoNs + 1n;
  return lastMonoNs.toString().padStart(20, '0');
}

interface SharedTopicCardinality {
  retainedCountEstimate: number;
  publishCount: number;
}

const sharedTopicCardinality = new WeakMap<ICache, Map<string, SharedTopicCardinality>>();

function getSharedTopicCardinality(cache: ICache, key: string): SharedTopicCardinality {
  let byKey = sharedTopicCardinality.get(cache);
  if (!byKey) {
    byKey = new Map();
    sharedTopicCardinality.set(cache, byKey);
  }
  let entry = byKey.get(key);
  if (!entry) {
    entry = { retainedCountEstimate: 0, publishCount: 0 };
    byKey.set(key, entry);
    boundMap(byKey, MAX_SHARED_CARDINALITY_TOPICS);
  } else {
    byKey.delete(key);
    byKey.set(key, entry);
  }
  return entry;
}

interface TopicCleanupState {
  nextAllowedAt: number;
  consecutiveErrors: number;
  inFlight: boolean;
  followUpTimer: ReturnType<typeof setTimeout> | null;
}

interface TopicCoordinator {
  topic: string;
  key: string;
  subscribers: Map<string, Subscription>;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  wakePending: boolean;
  idleDelayMs: number;
  consecutiveErrors: number;
  outageStartedAt: number | null;
  suppressedPollErrors: number;
  lastPollWarnAt: number;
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
  private readonly topics = new Map<string, TopicCoordinator>();
  private readonly cleanupByTopic = new Map<string, TopicCleanupState>();
  private nativeRangeDeleteUnsupported = false;
  private publishSequence = 0;
  private disposed = false;

  constructor(cache: ICache, config: CacheEventBusConfig = {}, logger?: ILogger) {
    const pollIntervalMs = config.pollIntervalMs ?? 1000;
    const maxIdlePollIntervalMs = config.maxIdlePollIntervalMs ?? Math.max(pollIntervalMs, DEFAULT_MAX_IDLE_POLL_INTERVAL_MS);
    const maxPollBackoffMs = config.maxPollBackoffMs ?? Math.max(pollIntervalMs, DEFAULT_MAX_POLL_BACKOFF_MS);
    const cleanupIntervalMs = config.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
    const eventTtlMs = config.eventTtlMs ?? 86400000; // 24 hours
    const maxEventsPerTopic = config.maxEventsPerTopic ?? DEFAULT_MAX_EVENTS_PER_TOPIC;
    if (typeof pollIntervalMs !== 'number' || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError(`pollIntervalMs must be a finite number > 0 (received ${String(pollIntervalMs)})`);
    }
    if (typeof maxIdlePollIntervalMs !== 'number' || !Number.isFinite(maxIdlePollIntervalMs) || maxIdlePollIntervalMs < pollIntervalMs) {
      throw new RangeError(`maxIdlePollIntervalMs must be a finite number >= pollIntervalMs (received ${String(maxIdlePollIntervalMs)})`);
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
    if (
      typeof maxEventsPerTopic !== 'number' ||
      !Number.isFinite(maxEventsPerTopic) ||
      !Number.isInteger(maxEventsPerTopic) ||
      maxEventsPerTopic < 0
    ) {
      throw new RangeError(`maxEventsPerTopic must be a finite integer >= 0 (received ${String(maxEventsPerTopic)})`);
    }
    this.cache = cache;
    this.logger = logger;
    this.config = {
      pollIntervalMs,
      maxIdlePollIntervalMs,
      maxPollBackoffMs,
      cleanupIntervalMs,
      eventTtlMs,
      maxEventsPerTopic,
      keyPrefix: config.keyPrefix ?? 'eventbus:',
    };
  }

  /**
   * Publish an event to a topic.
   * Stores the event in a sorted set, wakes any healthy local coordinator
   * without awaiting subscriber handlers, and triggers throttled retention.
   */
  async publish<T>(topic: string, event: T): Promise<void> {
    const storedEvent: StoredEvent<T> = {
      mono: nextMonoOrder(),
      sequence: String(++this.publishSequence).padStart(16, '0'),
      id: randomUUID(),
      topic,
      data: event,
      timestamp: Date.now(),
    };

    const key = `${this.config.keyPrefix}${topic}`;
    await this.cache.zadd(key, storedEvent.timestamp, JSON.stringify(storedEvent));

    const cleanupState = this.getOrCreateCleanupState(topic);
    const shared = getSharedTopicCardinality(this.cache, key);
    shared.publishCount++;
    shared.retainedCountEstimate++;

    // Wake local healthy subscribers immediately without awaiting handlers.
    const coordinator = this.topics.get(topic);
    if (coordinator && coordinator.subscribers.size > 0 && coordinator.consecutiveErrors === 0) {
      coordinator.idleDelayMs = this.config.pollIntervalMs;
      if (coordinator.inFlight) {
        coordinator.wakePending = true;
      } else {
        this.scheduleCoordinator(coordinator, 0);
      }
    }

    // Bound zero-subscriber topics too via throttled TTL or cardinality-cap cleanup.
    if (
      !this.disposed &&
      (Date.now() >= cleanupState.nextAllowedAt ||
        (cleanupState.consecutiveErrors === 0 &&
          this.config.maxEventsPerTopic > 0 &&
          shared.retainedCountEstimate > this.config.maxEventsPerTopic))
    ) {
      void this.maybeCleanupTopic(topic, key, () => !this.disposed, true).catch(() => {});
    }
  }

  /**
   * Subscribe to events on a topic.
   * Multiple subscribers on the same topic share one coordinator poll while
   * keeping independent cursors, retries, and serialized delivery queues.
   */
  subscribe<T>(topic: string, handler: EventHandler<T>): Unsubscribe {
    const subscriberId = randomUUID();
    const key = `${this.config.keyPrefix}${topic}`;

    const subscription: Subscription = {
      topic,
      handler: handler as (event: unknown) => Promise<void>,
      subscriberId,
      lastTimestamp: Date.now(),
      seenIds: new Map(),
      failedAttempts: new Map(),
      pendingIds: new Set(),
      deliveryQueue: [],
      delivering: false,
      active: true,
    };

    this.disposed = false;
    this.subscriptions.set(subscriberId, subscription);

    let coordinator = this.topics.get(topic);
    if (!coordinator) {
      coordinator = {
        topic,
        key,
        subscribers: new Map(),
        timer: null,
        inFlight: false,
        wakePending: false,
        idleDelayMs: this.config.pollIntervalMs,
        consecutiveErrors: 0,
        outageStartedAt: null,
        suppressedPollErrors: 0,
        lastPollWarnAt: 0,
      };
      this.topics.set(topic, coordinator);
    }
    coordinator.subscribers.set(subscriberId, subscription);

    if (!coordinator.inFlight && !coordinator.timer) {
      this.scheduleCoordinator(coordinator, this.config.pollIntervalMs);
    }

    return () => {
      const sub = this.subscriptions.get(subscriberId);
      if (sub) {
        sub.active = false;
        sub.deliveryQueue.length = 0;
        sub.pendingIds.clear();
        this.subscriptions.delete(subscriberId);
      }
      const coord = this.topics.get(topic);
      if (coord) {
        coord.subscribers.delete(subscriberId);
        if (coord.subscribers.size === 0) {
          if (coord.timer) {
            clearTimeout(coord.timer);
            coord.timer = null;
          }
          coord.wakePending = false;
          this.topics.delete(topic);
        }
      }
    };
  }

  private getOrCreateCleanupState(topic: string): TopicCleanupState {
    let state = this.cleanupByTopic.get(topic);
    if (!state) {
      state = {
        nextAllowedAt: 0,
        consecutiveErrors: 0,
        inFlight: false,
        followUpTimer: null,
      };
      this.cleanupByTopic.set(topic, state);
    }
    return state;
  }

  private scheduleCoordinator(coordinator: TopicCoordinator, delayMs: number): void {
    if (this.disposed || coordinator.subscribers.size === 0) {
      return;
    }
    if (coordinator.timer) {
      clearTimeout(coordinator.timer);
    }
    coordinator.timer = setTimeout(() => {
      coordinator.timer = null;
      void this.pollTopic(coordinator);
    }, delayMs);
    coordinator.timer.unref?.();
  }

  private async pollTopic(coordinator: TopicCoordinator): Promise<void> {
    if (this.disposed || coordinator.subscribers.size === 0 || coordinator.inFlight) {
      return;
    }
    coordinator.inFlight = true;
    let nextDelayMs = coordinator.idleDelayMs;

    try {
      let minCursor = Infinity;
      for (const sub of coordinator.subscribers.values()) {
        if (sub.active && sub.lastTimestamp < minCursor) {
          minCursor = sub.lastTimestamp;
        }
      }
      if (minCursor === Infinity) {
        return;
      }

      const now = Date.now();
      const rawEvents = await this.cache.zrangebyscore(coordinator.key, minCursor, now);

      if (this.disposed || coordinator.subscribers.size === 0) {
        return;
      }

      if (coordinator.consecutiveErrors > 0) {
        const outageDurationMs = coordinator.outageStartedAt === null
          ? 0
          : now - coordinator.outageStartedAt;
        this.logInfo(`[CacheEventBus] Polling recovered for topic "${coordinator.topic}"`, {
          topic: coordinator.topic,
          outageDurationMs,
          suppressedErrors: coordinator.suppressedPollErrors,
          attempts: coordinator.consecutiveErrors,
        });
        coordinator.consecutiveErrors = 0;
        coordinator.outageStartedAt = null;
        coordinator.suppressedPollErrors = 0;
        coordinator.lastPollWarnAt = 0;
        coordinator.idleDelayMs = this.config.pollIntervalMs;
      }

      // Parse each event once per topic poll cycle.
      const parsedEvents: Array<StoredEvent<unknown>> = [];
      const presentIds = new Set<string>();
      for (const eventJson of rawEvents) {
        try {
          const parsed = JSON.parse(eventJson) as StoredEvent<unknown>;
          parsedEvents.push(parsed);
          presentIds.add(parsed.id);
        } catch (err) {
          this.logWarn(`[CacheEventBus] Parse error for topic "${coordinator.topic}"`, {
            topic: coordinator.topic,
            error: errorSummary(err),
          });
        }
      }

      const maxQueueSize = Math.max(DEFAULT_MAX_EVENTS_PER_TOPIC, this.config.maxEventsPerTopic);
      let deliveredAnyNew = false;
      let anyQueueFull = false;
      for (const sub of [...coordinator.subscribers.values()]) {
        if (!sub.active) {
          continue;
        }
        // Drop retry entries for events evicted/trimmed from cache within the scanned range so they cannot pin the cursor.
        let droppedOrphanedFailure = false;
        if (sub.failedAttempts.size > 0 && minCursor <= now) {
          for (const [failedId, entry] of sub.failedAttempts) {
            if (
              entry.timestamp >= minCursor &&
              entry.timestamp <= now &&
              !presentIds.has(failedId) &&
              !sub.pendingIds.has(failedId)
            ) {
              sub.failedAttempts.delete(failedId);
              droppedOrphanedFailure = true;
              this.logWarn(`[CacheEventBus] Dropped missing failed event from retry tracking`, {
                topic: coordinator.topic,
                eventId: failedId,
                timestamp: entry.timestamp,
              });
            }
          }
        }
        const availableSlots = maxQueueSize - sub.pendingIds.size;
        if (availableSlots <= 0) {
          anyQueueFull = true;
          continue;
        }
        const batch: Array<StoredEvent<unknown>> = [];
        for (const ev of parsedEvents) {
          if (ev.timestamp < sub.lastTimestamp) {
            continue;
          }
          if (sub.seenIds.has(ev.id) || sub.pendingIds.has(ev.id)) {
            continue;
          }
          batch.push(ev);
          if (batch.length >= availableSlots) {
            anyQueueFull = true;
            break;
          }
        }
        if (batch.length > 0) {
          deliveredAnyNew = true;
          for (const ev of batch) {
            sub.pendingIds.add(ev.id);
            sub.deliveryQueue.push({
              ...ev,
              data: structuredClone(ev.data),
            });
          }
          if (!sub.delivering) {
            void this.drainSubscriber(sub);
          }
        } else if (
          droppedOrphanedFailure &&
          sub.failedAttempts.size === 0 &&
          !sub.delivering &&
          sub.pendingIds.size === 0 &&
          sub.seenIds.size > 0
        ) {
          let maxSeenTs = sub.lastTimestamp;
          for (const ts of sub.seenIds.values()) {
            if (ts > maxSeenTs) {
              maxSeenTs = ts;
            }
          }
          if (maxSeenTs > sub.lastTimestamp) {
            for (const [id, ts] of sub.seenIds) {
              if (ts < maxSeenTs) {
                sub.seenIds.delete(id);
              }
            }
            sub.lastTimestamp = maxSeenTs;
          }
        }
      }

      if (deliveredAnyNew || anyQueueFull) {
        coordinator.idleDelayMs = this.config.pollIntervalMs;
        nextDelayMs = this.config.pollIntervalMs;
      } else {
        coordinator.idleDelayMs = Math.min(this.config.maxIdlePollIntervalMs, coordinator.idleDelayMs * 2);
        nextDelayMs = coordinator.idleDelayMs;
      }

      if (this.disposed || coordinator.subscribers.size === 0) {
        return;
      }

      await this.maybeCleanupTopic(
        coordinator.topic,
        coordinator.key,
        () => !this.disposed && coordinator.subscribers.size > 0,
        false,
      );
    } catch (err) {
      const now = Date.now();
      coordinator.consecutiveErrors++;
      if (coordinator.outageStartedAt === null) {
        coordinator.outageStartedAt = now;
      }
      nextDelayMs = computeBackoffDelay(
        this.config.pollIntervalMs,
        this.config.maxPollBackoffMs,
        coordinator.consecutiveErrors,
      );
      if (coordinator.lastPollWarnAt === 0 || now - coordinator.lastPollWarnAt >= WARN_RATE_LIMIT_MS) {
        const suppressed = coordinator.suppressedPollErrors;
        coordinator.suppressedPollErrors = 0;
        coordinator.lastPollWarnAt = now;
        this.logWarn(`[CacheEventBus] Poll error for topic "${coordinator.topic}"`, {
          topic: coordinator.topic,
          consecutiveErrors: coordinator.consecutiveErrors,
          retryInMs: nextDelayMs,
          suppressedErrors: suppressed,
          error: errorSummary(err),
        });
      } else {
        coordinator.suppressedPollErrors++;
      }
    } finally {
      coordinator.inFlight = false;
      if (!this.disposed && coordinator.subscribers.size > 0) {
        if (coordinator.wakePending && coordinator.consecutiveErrors === 0) {
          coordinator.wakePending = false;
          coordinator.idleDelayMs = this.config.pollIntervalMs;
          this.scheduleCoordinator(coordinator, 0);
        } else {
          this.scheduleCoordinator(coordinator, nextDelayMs);
        }
      }
    }
  }

  private async drainSubscriber(sub: Subscription): Promise<void> {
    if (sub.delivering || !sub.active) {
      return;
    }
    sub.delivering = true;
    try {
      while (sub.active && sub.deliveryQueue.length > 0) {
        // Process current queued batch in order while isolating failures per subscriber.
        const batch = sub.deliveryQueue.splice(0, sub.deliveryQueue.length);
        let maxTimestamp = sub.lastTimestamp;
        let blockedByFailure = false;

        for (const storedEvent of batch) {
          if (!sub.active) {
            return;
          }
          if (sub.seenIds.has(storedEvent.id)) {
            sub.pendingIds.delete(storedEvent.id);
            if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
              maxTimestamp = storedEvent.timestamp;
            }
            continue;
          }

          try {
            await sub.handler(storedEvent.data);
            if (!sub.active) {
              return;
            }
            sub.failedAttempts.delete(storedEvent.id);
            sub.seenIds.set(storedEvent.id, storedEvent.timestamp);
            boundMap(sub.seenIds, DEFAULT_MAX_SEEN_IDS);
            if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
              maxTimestamp = storedEvent.timestamp;
            }
          } catch (err) {
            const attempts = (sub.failedAttempts.get(storedEvent.id)?.attempts ?? 0) + 1;
            sub.failedAttempts.set(storedEvent.id, { attempts, timestamp: storedEvent.timestamp });
            boundMap(sub.failedAttempts, DEFAULT_MAX_SEEN_IDS);
            this.logWarn(
              `[CacheEventBus] Handler error for topic "${sub.topic}" (attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS})`,
              { topic: sub.topic, eventId: storedEvent.id, attempts, error: errorSummary(err) },
            );
            if (attempts >= MAX_DELIVERY_ATTEMPTS) {
              sub.failedAttempts.delete(storedEvent.id);
              sub.seenIds.set(storedEvent.id, storedEvent.timestamp);
              boundMap(sub.seenIds, DEFAULT_MAX_SEEN_IDS);
              if (!blockedByFailure && storedEvent.timestamp > maxTimestamp) {
                maxTimestamp = storedEvent.timestamp;
              }
            } else {
              blockedByFailure = true;
            }
          } finally {
            sub.pendingIds.delete(storedEvent.id);
          }
        }

        if (
          !blockedByFailure &&
          sub.failedAttempts.size === 0 &&
          sub.deliveryQueue.length === 0 &&
          sub.pendingIds.size === 0
        ) {
          for (const ts of sub.seenIds.values()) {
            if (ts > maxTimestamp) {
              maxTimestamp = ts;
            }
          }
        }

        let safeCursor = maxTimestamp;
        if (sub.failedAttempts.size > 0) {
          let minFailedTs = Infinity;
          for (const entry of sub.failedAttempts.values()) {
            if (entry.timestamp < minFailedTs) {
              minFailedTs = entry.timestamp;
            }
          }
          safeCursor = Math.min(maxTimestamp, minFailedTs);
        }

        if (safeCursor > sub.lastTimestamp) {
          for (const [id, ts] of sub.seenIds) {
            if (ts < safeCursor) {
              sub.seenIds.delete(id);
            }
          }
          sub.lastTimestamp = safeCursor;
        }
      }
    } finally {
      sub.delivering = false;
    }
  }

  /**
   * Coordinate TTL and cardinality cleanup per topic with its own schedule and failure backoff.
   * Prefers native `zremrangebyscore` when supported, falling back to bounded `zrem` batches.
   */
  private async maybeCleanupTopic(
    topic: string,
    key: string,
    isActive: () => boolean,
    forceForCardinalityBurst: boolean,
  ): Promise<void> {
    if (!isActive()) {
      return;
    }
    const now = Date.now();
    const state = this.getOrCreateCleanupState(topic);
    const shared = getSharedTopicCardinality(this.cache, key);
    const ttlDue = now >= state.nextAllowedAt;
    const cardinalityDue =
      forceForCardinalityBurst &&
      state.consecutiveErrors === 0 &&
      this.config.maxEventsPerTopic > 0 &&
      shared.retainedCountEstimate > this.config.maxEventsPerTopic;
    if (state.inFlight || (!ttlDue && !cardinalityDue)) {
      return;
    }
    if (state.followUpTimer) {
      clearTimeout(state.followUpTimer);
      state.followUpTimer = null;
    }

    state.inFlight = true;
    try {
      for (let pass = 0; pass < MAX_CLEANUP_PASSES && isActive(); pass++) {
        const observedPublishes = shared.publishCount;
        const passNow = Date.now();

        // Run TTL sweep only on pass 0 when ttlDue so S-280.14 throttling is never violated.
        if (pass === 0 && ttlDue) {
          const cutoff = passNow - this.config.eventTtlMs;
          await this.removeRange(topic, key, 0, cutoff, isActive);
          state.nextAllowedAt = Date.now() + this.config.cleanupIntervalMs;
        }

        let remainingAfterTrim = shared.retainedCountEstimate;
        if (this.config.maxEventsPerTopic > 0 && isActive()) {
          remainingAfterTrim = await this.trimTopicToMaxEvents(topic, key, passNow, isActive);
        }

        const arrived = Math.max(0, shared.publishCount - observedPublishes);
        shared.retainedCountEstimate = remainingAfterTrim + arrived;
        state.consecutiveErrors = 0;

        if (this.config.maxEventsPerTopic === 0 || shared.retainedCountEstimate <= this.config.maxEventsPerTopic) {
          break;
        }
      }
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
      if (
        isActive() &&
        !this.disposed &&
        state.consecutiveErrors === 0 &&
        this.config.maxEventsPerTopic > 0 &&
        shared.retainedCountEstimate > this.config.maxEventsPerTopic &&
        !state.followUpTimer
      ) {
        state.followUpTimer = setTimeout(() => {
          state.followUpTimer = null;
          void this.maybeCleanupTopic(topic, key, () => !this.disposed, true).catch(() => {});
        }, 0);
        state.followUpTimer.unref?.();
      }
    }
  }

  private async trimTopicToMaxEvents(
    topic: string,
    key: string,
    now: number,
    isActive: () => boolean,
  ): Promise<number> {
    const allMembers = await this.cache.zrangebyscore(key, 0, now);
    if (!isActive() || allMembers.length <= this.config.maxEventsPerTopic) {
      return allMembers.length;
    }

    const overflowCount = allMembers.length - this.config.maxEventsPerTopic;
    const boundaryRaw = allMembers[overflowCount];
    let boundaryTs: number | undefined;
    if (boundaryRaw !== undefined) {
      try {
        const parsed = JSON.parse(boundaryRaw) as Partial<StoredEvent<unknown>>;
        if (typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
          boundaryTs = parsed.timestamp;
        }
      } catch {
        boundaryTs = undefined;
      }
    }

    if (boundaryTs === undefined) {
      // Fallback: delete strictly the exact overflow prefix members in bounded batches.
      await this.removeMembersInBatches(key, allMembers.slice(0, overflowCount), isActive);
      return this.config.maxEventsPerTopic;
    }

    // Delete full obsolete timestamp buckets strictly older than boundaryTs.
    let hasOlderThanBoundary = false;
    const boundaryOverflowMembers: string[] = [];
    for (let i = 0; i < overflowCount; i++) {
      const raw = allMembers[i]!;
      let ts: number | undefined;
      try {
        const parsed = JSON.parse(raw) as Partial<StoredEvent<unknown>>;
        if (typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
          ts = parsed.timestamp;
        }
      } catch {
        ts = undefined;
      }
      if (ts !== undefined && ts < boundaryTs) {
        hasOlderThanBoundary = true;
      } else {
        boundaryOverflowMembers.push(raw);
      }
    }

    if (hasOlderThanBoundary && boundaryTs > 0 && isActive()) {
      await this.removeRange(topic, key, 0, boundaryTs - 1, isActive);
    }

    // Never delete the entire boundary timestamp bucket; remove only overflow members.
    if (boundaryOverflowMembers.length > 0 && isActive()) {
      await this.removeMembersInBatches(key, boundaryOverflowMembers, isActive);
    }
    return this.config.maxEventsPerTopic;
  }

  private async removeRange(
    topic: string,
    key: string,
    min: number,
    max: number,
    isActive: () => boolean,
  ): Promise<void> {
    if (!this.nativeRangeDeleteUnsupported && typeof this.cache.zremrangebyscore === 'function') {
      try {
        await this.cache.zremrangebyscore(key, min, max);
      } catch (err) {
        if (err instanceof Error && err.name === 'UnsupportedCacheOperationError') {
          this.nativeRangeDeleteUnsupported = true;
          this.logInfo('[CacheEventBus] Remote cache lacks zremrangebyscore; falling back to bounded zrem batches', {
            topic,
          });
          await this.cleanupTopicWithBoundedZrem(key, min, max, isActive);
        } else {
          throw err;
        }
      }
    } else {
      await this.cleanupTopicWithBoundedZrem(key, min, max, isActive);
    }
  }

  private async cleanupTopicWithBoundedZrem(
    key: string,
    min: number,
    max: number,
    isActive: () => boolean,
  ): Promise<void> {
    const oldEvents = await this.cache.zrangebyscore(key, min, max);
    await this.removeMembersInBatches(key, oldEvents, isActive);
  }

  private async removeMembersInBatches(
    key: string,
    members: readonly string[],
    isActive: () => boolean,
  ): Promise<void> {
    for (let i = 0; i < members.length; i += CLEANUP_BATCH_SIZE) {
      if (!isActive()) {
        return;
      }
      const batch = members.slice(i, i + CLEANUP_BATCH_SIZE);
      await Promise.all(batch.map((oldEvent) => this.cache.zrem(key, oldEvent)));
    }
  }

  private logInfo(message: string, meta?: Record<string, unknown>): void {
    this.logger?.info(message, meta);
  }

  private logWarn(message: string, meta?: Record<string, unknown>): void {
    this.logger?.warn(message, meta);
  }

  disconnect(): void {
    this.disposed = true;
    for (const sub of this.subscriptions.values()) {
      sub.active = false;
      sub.deliveryQueue.length = 0;
      sub.pendingIds.clear();
    }
    for (const coord of this.topics.values()) {
      if (coord.timer) {
        clearTimeout(coord.timer);
        coord.timer = null;
      }
      coord.wakePending = false;
      coord.subscribers.clear();
    }
    for (const state of this.cleanupByTopic.values()) {
      if (state.followUpTimer) {
        clearTimeout(state.followUpTimer);
        state.followUpTimer = null;
      }
    }
    this.subscriptions.clear();
    this.topics.clear();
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
