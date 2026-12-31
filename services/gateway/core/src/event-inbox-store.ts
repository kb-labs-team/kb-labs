/**
 * Durable Event Inbox & Delivery Store backed by `IDocumentDatabase` with
 * optional best-effort `IEventBus` wake-up hints (ADR-0071 §3.2; `S-440.2`,
 * `S-447.1–.5`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { IEventBus } from '@kb-labs/core-platform/adapters';
import {
  EVENTS_INGESTED_TOPIC,
  PlatformEventSchema,
  type DeliveryRecord,
  type DeliveryStatus,
  type EventFanoutState,
  type EventInboxRecord,
  type PlatformEvent,
  type SubscriptionRecord,
} from '@kb-labs/gateway-contracts';

export const EVENT_INBOX_COLLECTION = 'event_inbox';
export const EVENT_DELIVERIES_COLLECTION = 'event_deliveries';

export const DEFAULT_DELIVERY_MAX_ATTEMPTS = 5;
export const DEFAULT_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DELIVERY_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_DELIVERY_MAX_BACKOFF_MS = 5 * 60 * 1000;
export const DEFAULT_DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SWEEP_LIMIT = 50;

const REPLAYABLE_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  'dead_letter',
  'expired',
  'rejected',
]);

export interface EventInboxStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly eventBus?: IEventBus;
  readonly now?: () => number;
  readonly defaultMaxAttempts?: number;
  readonly defaultTtlMs?: number;
  readonly defaultBaseBackoffMs?: number;
  readonly defaultMaxBackoffMs?: number;
  readonly defaultRetentionMs?: number;
}

export interface IngestEventInput {
  readonly event: PlatformEvent;
  readonly dedupKey: string;
  readonly bodyHash?: string;
  readonly payloadDigest?: string;
  readonly requireBodyHashCheck?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly eventTimestampMs?: number;
  readonly replayWindowSec?: number;
}

export type IngestEventResult =
  | { readonly status: 'accepted'; readonly eventId: string }
  | { readonly status: 'duplicate'; readonly eventId: string }
  | {
      readonly status: 'conflict';
      readonly existingEventId: string;
      readonly reason: 'payload_digest_mismatch';
    }
  | {
      readonly status: 'replay_rejected';
      readonly existingEventId?: string;
      readonly reason?: string;
    };

export interface FanoutOptions {
  readonly now?: number;
  readonly defaultMaxAttempts?: number;
  readonly defaultTtlMs?: number;
  readonly onAfterDeliveryCreated?: (
    index: number,
    delivery: DeliveryRecord,
  ) => void | Promise<void>;
  readonly beforeMarkReconciled?: (
    event: PlatformEvent,
    eventId: string,
    receivedAtMs: number,
  ) => void | Promise<void>;
}

export interface FanoutResult {
  readonly eventId: string;
  readonly created: DeliveryRecord[];
  readonly existing: DeliveryRecord[];
  readonly total: number;
}

export interface ClaimDeliveryInput {
  readonly deliveryId?: string;
  readonly workerId: string;
  readonly leaseMs: number;
  readonly now?: number;
}

export interface MarkFailedInput {
  readonly error: string;
  readonly retryable?: boolean;
  readonly reason?: string;
  readonly now?: number;
  readonly leaseOwner?: string;
}

export interface SweepInput {
  readonly workerId: string;
  readonly leaseMs: number;
  readonly resolveSubscriptions: (
    event: PlatformEvent,
  ) => Promise<readonly SubscriptionRecord[]> | readonly SubscriptionRecord[];
  readonly beforeMarkReconciled?: (
    event: PlatformEvent,
    eventId: string,
    receivedAtMs: number,
  ) => void | Promise<void>;
  readonly limit?: number;
  readonly now?: number;
}

export interface SweepResult {
  readonly reconciledEventIds: string[];
  readonly expiredDeliveryIds: string[];
  readonly claimedDeliveries: DeliveryRecord[];
}

export interface ListDeliveriesFilter {
  readonly eventId?: string;
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly subscriptionId?: string;
  readonly status?: DeliveryStatus | readonly DeliveryStatus[];
  readonly limit?: number;
}

export interface FindRecentEventsQuery {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly allowedSources?: ReadonlySet<string> | readonly string[];
  readonly eventType: string;
  readonly correlationKey: string;
  readonly sinceMs?: number;
  readonly limit?: number;
}

export interface RecentEventMatch {
  readonly tenantId: string;
  readonly projectId: string;
  readonly eventType: string;
  readonly correlationKey: string;
  readonly eventId: string;
  readonly payload?: Record<string, unknown>;
  readonly receivedAtMs: number;
}

interface EventInboxDoc extends BaseDocument {
  eventId: string;
  dedupKey: string;
  source: string;
  bodyHash?: string;
  payloadDigest?: string;
  /**
   * Unique index key enforcing cross-instance replay protection when
   * `requireBodyHashCheck` is enabled and `bodyHash` is present.
   * For unhashed/unchecked events, stores a unique per-event sentinel so
   * backends that compare `undefined` values in unique indexes never collide.
   */
  bodyHashKey?: string;
  event: PlatformEvent;
  fanoutState: EventFanoutState;
  receivedAt: number;
  headers?: Record<string, string>;
}

interface DeliveryDoc extends BaseDocument {
  deliveryId: string;
  /**
   * Unique index key:
   * - For original fan-out deliveries: `["fanout", eventId, projectId, subscriptionId]`
   * - For audited replay deliveries: `["replay", deliveryId]`
   */
  dedupDeliveryKey: string;
  eventId: string;
  tenantId: string;
  projectId: string;
  subscriptionId: string;
  status: DeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  expiresAt: number;
  retentionUntil?: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  runId?: string;
  reason?: string;
  lastError?: string;
  replayedFromDeliveryId?: string;
  replayedBy?: string;
  deliveryCreatedAt: number;
  deliveryUpdatedAt: number;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function assertPositiveFinite(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive finite number`);
  }
  return value;
}

function fanoutDeliveryKey(eventId: string, projectId: string, subscriptionId: string): string {
  return JSON.stringify(['fanout', eventId, projectId, subscriptionId]);
}

function replayDeliveryKey(deliveryId: string): string {
  return JSON.stringify(['replay', deliveryId]);
}

function buildBodyHashKey(source: string, bodyHash: string): string {
  return `hash:${JSON.stringify([source, bodyHash])}`;
}

export function extractEventCorrelationKey(event: PlatformEvent): string | undefined {
  // Precedence: explicit payload data.correlationKey > normalized provider semantic
  // event.correlationKey > transport-level correlationId > subject.
  const data = event.data as Record<string, unknown> | undefined;
  const dataCorrelationKey = data?.correlationKey;
  if (typeof dataCorrelationKey === 'string' && dataCorrelationKey.trim().length > 0) {
    return dataCorrelationKey.trim();
  }
  if (typeof event.correlationKey === 'string' && event.correlationKey.trim().length > 0) {
    return event.correlationKey.trim();
  }
  if (typeof event.correlationId === 'string' && event.correlationId.trim().length > 0) {
    return event.correlationId.trim();
  }
  if (typeof event.subject === 'string' && event.subject.trim().length > 0) {
    return event.subject.trim();
  }
  return undefined;
}

function eventMatchesCorrelationKey(event: PlatformEvent, correlationKey: string): boolean {
  return extractEventCorrelationKey(event) === correlationKey;
}

function docToEventRecord(doc: EventInboxDoc): EventInboxRecord {
  return {
    eventId: doc.eventId,
    dedupKey: doc.dedupKey,
    ...(doc.bodyHash !== undefined ? { bodyHash: doc.bodyHash } : {}),
    event: doc.event,
    fanoutState: doc.fanoutState,
    receivedAt: doc.receivedAt,
    ...(doc.headers !== undefined ? { headers: { ...doc.headers } } : {}),
  };
}

function docToDeliveryRecord(doc: DeliveryDoc): DeliveryRecord {
  return {
    deliveryId: doc.deliveryId,
    eventId: doc.eventId,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    subscriptionId: doc.subscriptionId,
    status: doc.status,
    attempts: doc.attempts,
    maxAttempts: doc.maxAttempts,
    nextAttemptAt: doc.nextAttemptAt,
    expiresAt: doc.expiresAt,
    ...(doc.retentionUntil !== undefined ? { retentionUntil: doc.retentionUntil } : {}),
    ...(doc.leaseOwner !== undefined ? { leaseOwner: doc.leaseOwner } : {}),
    ...(doc.leaseExpiresAt !== undefined ? { leaseExpiresAt: doc.leaseExpiresAt } : {}),
    ...(doc.runId !== undefined ? { runId: doc.runId } : {}),
    ...(doc.reason !== undefined ? { reason: doc.reason } : {}),
    ...(doc.lastError !== undefined ? { lastError: doc.lastError } : {}),
    ...(doc.replayedFromDeliveryId !== undefined
      ? { replayedFromDeliveryId: doc.replayedFromDeliveryId }
      : {}),
    ...(doc.replayedBy !== undefined ? { replayedBy: doc.replayedBy } : {}),
    createdAt: doc.deliveryCreatedAt,
    updatedAt: doc.deliveryUpdatedAt,
  };
}

export class EventInboxStore {
  private readonly docs: IDocumentDatabase;
  private readonly eventBus?: IEventBus;
  private readonly now: () => number;
  private readonly defaultMaxAttempts: number;
  private readonly defaultTtlMs: number;
  private readonly defaultBaseBackoffMs: number;
  private readonly defaultMaxBackoffMs: number;
  private readonly defaultRetentionMs: number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: EventInboxStoreOptions) {
    this.docs = options.docs;
    this.eventBus = options.eventBus;
    this.now = options.now ?? Date.now;
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? DEFAULT_DELIVERY_MAX_ATTEMPTS;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_DELIVERY_TTL_MS;
    this.defaultBaseBackoffMs = options.defaultBaseBackoffMs ?? DEFAULT_DELIVERY_BASE_BACKOFF_MS;
    this.defaultMaxBackoffMs = options.defaultMaxBackoffMs ?? DEFAULT_DELIVERY_MAX_BACKOFF_MS;
    this.defaultRetentionMs = options.defaultRetentionMs ?? DEFAULT_DELIVERY_RETENTION_MS;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = (async () => {
        await this.docs.ensureCollection(EVENT_INBOX_COLLECTION, {
          indexes: [
            { path: 'eventId', unique: true },
            { path: 'dedupKey', unique: true },
            { path: 'bodyHashKey', unique: true, sparse: true },
            { path: 'fanoutState' },
            { path: ['source', 'bodyHash'] },
          ],
        });
        await this.docs.ensureCollection(EVENT_DELIVERIES_COLLECTION, {
          indexes: [
            { path: 'deliveryId', unique: true },
            { path: 'dedupDeliveryKey', unique: true },
            { path: 'eventId' },
            { path: ['status', 'nextAttemptAt'] },
            { path: ['tenantId', 'projectId', 'subscriptionId'] },
          ],
        });
      })();
    }
    await this.initialised;
  }

  private computeBackoffMs(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    return Math.min(this.defaultMaxBackoffMs, this.defaultBaseBackoffMs * 2 ** exponent);
  }

  private async findEventDocByDedupKey(
    store: IDocumentDatabase | IDocumentTransaction,
    dedupKey: string,
  ): Promise<EventInboxDoc | null> {
    const [doc] = await store.find<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { dedupKey: { $eq: dedupKey } },
      { limit: 1 },
    );
    return doc ?? null;
  }

  private async findEventDocByBodyHashKey(
    store: IDocumentDatabase | IDocumentTransaction,
    bodyHashKey: string,
  ): Promise<EventInboxDoc | null> {
    const [doc] = await store.find<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { bodyHashKey: { $eq: bodyHashKey } },
      { limit: 1 },
    );
    return doc ?? null;
  }

  private async findDeliveryDocById(deliveryId: string): Promise<DeliveryDoc | null> {
    const [doc] = await this.docs.find<DeliveryDoc>(
      EVENT_DELIVERIES_COLLECTION,
      { deliveryId: { $eq: deliveryId } },
      { limit: 1 },
    );
    return doc ?? null;
  }

  async ingestEvent(input: IngestEventInput): Promise<IngestEventResult> {
    await this.ensureSchema();
    const dedupKey = assertNonEmpty(input.dedupKey, 'dedupKey');
    const event = PlatformEventSchema.parse(input.event);
    const bodyHash = input.bodyHash !== undefined ? assertNonEmpty(input.bodyHash, 'bodyHash') : undefined;
    const payloadDigest =
      input.payloadDigest !== undefined ? assertNonEmpty(input.payloadDigest, 'payloadDigest') : undefined;
    const headers = input.headers ? { ...input.headers } : undefined;
    const nowMs = this.now();

    if (
      input.eventTimestampMs !== undefined &&
      input.replayWindowSec !== undefined &&
      Number.isFinite(input.eventTimestampMs) &&
      Number.isFinite(input.replayWindowSec) &&
      input.replayWindowSec >= 0 &&
      Math.abs(nowMs - input.eventTimestampMs) > input.replayWindowSec * 1000
    ) {
      return { status: 'replay_rejected', reason: 'timestamp_outside_window' };
    }

    const result = await this.withLock<IngestEventResult>(async () => {
      const requireBodyHashCheck = input.requireBodyHashCheck ?? true;
      const existing = await this.findEventDocByDedupKey(this.docs, dedupKey);
      if (existing) {
        if (
          payloadDigest !== undefined &&
          existing.payloadDigest !== undefined &&
          existing.payloadDigest !== payloadDigest
        ) {
          return {
            status: 'conflict',
            existingEventId: existing.eventId,
            reason: 'payload_digest_mismatch',
          };
        }
        if (
          requireBodyHashCheck &&
          bodyHash !== undefined &&
          existing.bodyHash !== undefined &&
          existing.bodyHash !== bodyHash
        ) {
          return {
            status: 'replay_rejected',
            existingEventId: existing.eventId,
            reason: 'body_hash_mismatch',
          };
        }
        return { status: 'duplicate', eventId: existing.eventId };
      }

      if (requireBodyHashCheck && bodyHash !== undefined) {
        const [replayMatch] = await this.docs.find<EventInboxDoc>(
          EVENT_INBOX_COLLECTION,
          {
            source: { $eq: event.source },
            bodyHash: { $eq: bodyHash },
          },
          { limit: 1 },
        );
        if (replayMatch) {
          return {
            status: 'replay_rejected',
            existingEventId: replayMatch.eventId,
            reason: 'body_hash_replay_detected',
          };
        }
      }

      const eventId = `evt_${randomUUID()}`;
      const ts = this.now();
      const enforcedBodyHashKey =
        requireBodyHashCheck && bodyHash !== undefined
          ? buildBodyHashKey(event.source, bodyHash)
          : undefined;
      const bodyHashKey = enforcedBodyHashKey ?? `unhashed:${eventId}`;

      try {
        await this.docs.insertOne<EventInboxDoc>(EVENT_INBOX_COLLECTION, {
          eventId,
          dedupKey,
          source: event.source,
          ...(bodyHash !== undefined ? { bodyHash } : {}),
          ...(payloadDigest !== undefined ? { payloadDigest } : {}),
          bodyHashKey,
          event,
          fanoutState: 'pending',
          receivedAt: ts,
          ...(headers !== undefined ? { headers } : {}),
        });
        return { status: 'accepted', eventId };
      } catch (err) {
        // Only treat as duplicate/replay when a concurrent writer actually committed a
        // conflicting dedupKey or bodyHashKey. Pre-persist storage errors must propagate
        // so the dedupKey is never burned.
        const raced = await this.findEventDocByDedupKey(this.docs, dedupKey);
        if (raced) {
          if (
            payloadDigest !== undefined &&
            raced.payloadDigest !== undefined &&
            raced.payloadDigest !== payloadDigest
          ) {
            return {
              status: 'conflict',
              existingEventId: raced.eventId,
              reason: 'payload_digest_mismatch',
            };
          }
          if (
            requireBodyHashCheck &&
            bodyHash !== undefined &&
            raced.bodyHash !== undefined &&
            raced.bodyHash !== bodyHash
          ) {
            return {
              status: 'replay_rejected',
              existingEventId: raced.eventId,
              reason: 'body_hash_mismatch',
            };
          }
          return { status: 'duplicate', eventId: raced.eventId };
        }
        if (enforcedBodyHashKey !== undefined) {
          const replayRaced = await this.findEventDocByBodyHashKey(
            this.docs,
            enforcedBodyHashKey,
          );
          if (replayRaced) {
            return {
              status: 'replay_rejected',
              existingEventId: replayRaced.eventId,
              reason: 'body_hash_replay_detected',
            };
          }
        }
        throw err;
      }
    });

    if (result.status === 'accepted' && this.eventBus) {
      try {
        await this.eventBus.publish(EVENTS_INGESTED_TOPIC, { eventId: result.eventId });
      } catch {
        // Best-effort wake-up hint: never fail durable ingestion.
      }
    }

    return result;
  }

  async getEvent(eventId: string): Promise<EventInboxRecord | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(eventId, 'eventId');
    const [doc] = await this.docs.find<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { eventId: { $eq: id } },
      { limit: 1 },
    );
    return doc ? docToEventRecord(doc) : null;
  }

  async fanoutEvent(
    eventId: string,
    subscriptions: readonly SubscriptionRecord[],
    options?: FanoutOptions,
  ): Promise<FanoutResult> {
    await this.ensureSchema();
    const id = assertNonEmpty(eventId, 'eventId');
    const eventRecord = await this.getEvent(id);
    if (!eventRecord) {
      throw new Error(`Event "${id}" not found`);
    }

    const ts = options?.now ?? this.now();
    const created: DeliveryRecord[] = [];
    const existing: DeliveryRecord[] = [];

    for (let i = 0; i < subscriptions.length; i++) {
      const sub = subscriptions[i]!;
      if (sub.deletedAt !== undefined) {
        continue;
      }

      const key = fanoutDeliveryKey(id, sub.projectId, sub.subscriptionId);
      const [alreadyExists] = await this.docs.find<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        { dedupDeliveryKey: { $eq: key } },
        { limit: 1 },
      );
      if (alreadyExists) {
        existing.push(docToDeliveryRecord(alreadyExists));
        continue;
      }

      const deliveryId = `dlv_${randomUUID()}`;
      const maxAttempts = sub.maxAttempts ?? options?.defaultMaxAttempts ?? this.defaultMaxAttempts;
      const ttlMs = sub.ttlMs ?? options?.defaultTtlMs ?? this.defaultTtlMs;
      const status: DeliveryStatus = sub.enabled ? 'pending' : 'suppressed';

      let inserted: DeliveryRecord;
      try {
        const doc = await this.docs.insertOne<DeliveryDoc>(EVENT_DELIVERIES_COLLECTION, {
          deliveryId,
          dedupDeliveryKey: key,
          eventId: id,
          tenantId: sub.tenantId,
          projectId: sub.projectId,
          subscriptionId: sub.subscriptionId,
          status,
          attempts: 0,
          maxAttempts,
          nextAttemptAt: ts,
          expiresAt: ts + ttlMs,
          ...(status === 'suppressed' ? { reason: 'paused' } : {}),
          deliveryCreatedAt: ts,
          deliveryUpdatedAt: ts,
        });
        inserted = docToDeliveryRecord(doc);
        created.push(inserted);
      } catch (err) {
        const [raced] = await this.docs.find<DeliveryDoc>(
          EVENT_DELIVERIES_COLLECTION,
          { dedupDeliveryKey: { $eq: key } },
          { limit: 1 },
        );
        if (raced) {
          existing.push(docToDeliveryRecord(raced));
          continue;
        }
        throw err;
      }

      if (options?.onAfterDeliveryCreated) {
        await options.onAfterDeliveryCreated(i, inserted);
      }
    }

    if (options?.beforeMarkReconciled) {
      await options.beforeMarkReconciled(eventRecord.event, id, eventRecord.receivedAt);
    }

    await this.docs.updateOne<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { eventId: { $eq: id } },
      { $set: { fanoutState: 'complete' } },
    );

    return {
      eventId: id,
      created,
      existing,
      total: created.length + existing.length,
    };
  }

  async claimDelivery(input: ClaimDeliveryInput): Promise<DeliveryRecord | null> {
    await this.ensureSchema();
    const workerId = assertNonEmpty(input.workerId, 'workerId');
    const leaseMs = assertPositiveFinite(input.leaseMs, 'leaseMs');
    const ts = input.now ?? this.now();

    return this.withLock(async () => {
      const claimFilterBase = {
        status: { $in: ['pending', 'retry'] as DeliveryStatus[] },
        nextAttemptAt: { $lte: ts },
        expiresAt: { $gt: ts },
        $or: [
          { leaseExpiresAt: { $exists: false } },
          { leaseExpiresAt: { $lte: ts } },
        ],
      } satisfies DocumentFilter<DeliveryDoc>;

      if (input.deliveryId !== undefined) {
        const deliveryId = assertNonEmpty(input.deliveryId, 'deliveryId');
        const updated = await this.docs.updateOne<DeliveryDoc>(
          EVENT_DELIVERIES_COLLECTION,
          {
            ...claimFilterBase,
            deliveryId: { $eq: deliveryId },
          },
          {
            $set: {
              leaseOwner: workerId,
              leaseExpiresAt: ts + leaseMs,
              deliveryUpdatedAt: ts,
            },
            $inc: { attempts: 1 },
          },
        );
        return updated ? docToDeliveryRecord(updated) : null;
      }

      const candidates = await this.docs.find<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        claimFilterBase,
        { sort: { nextAttemptAt: 1 }, limit: 25 },
      );

      for (const candidate of candidates) {
        const updated = await this.docs.updateOne<DeliveryDoc>(
          EVENT_DELIVERIES_COLLECTION,
          {
            ...claimFilterBase,
            deliveryId: { $eq: candidate.deliveryId },
          },
          {
            $set: {
              leaseOwner: workerId,
              leaseExpiresAt: ts + leaseMs,
              deliveryUpdatedAt: ts,
            },
            $inc: { attempts: 1 },
          },
        );
        if (updated) {
          return docToDeliveryRecord(updated);
        }
      }
      return null;
    });
  }

  async markAdmitted(
    deliveryId: string,
    runId: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(deliveryId, 'deliveryId');
    const resolvedRunId = assertNonEmpty(runId, 'runId');
    const ts = now ?? this.now();

    return this.withLock(async () => {
      const existing = await this.findDeliveryDocById(id);
      if (!existing) {
        throw new Error(`Delivery "${id}" not found`);
      }
      if (existing.status === 'admitted') {
        if (existing.runId === resolvedRunId) {
          return docToDeliveryRecord(existing);
        }
        throw new Error(
          `Delivery "${id}" is already admitted with runId "${existing.runId}", cannot overwrite with "${resolvedRunId}"`,
        );
      }

      const filter: DocumentFilter<DeliveryDoc> =
        leaseOwner !== undefined
          ? {
              $and: [
                { deliveryId: { $eq: id } },
                { leaseOwner: { $eq: leaseOwner } },
                { status: { $in: ['pending', 'retry'] as DeliveryStatus[] } },
              ],
            }
          : { deliveryId: { $eq: id } };

      const updated = await this.docs.updateOne<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        filter,
        {
          $set: {
            status: 'admitted',
            runId: resolvedRunId,
            deliveryUpdatedAt: ts,
          },
          $unset: {
            leaseOwner: 1,
            leaseExpiresAt: 1,
            lastError: 1,
            reason: 1,
          },
        },
      );
      if (!updated) {
        if (leaseOwner !== undefined) {
          throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
        }
        throw new Error(`Delivery "${id}" not found`);
      }
      return docToDeliveryRecord(updated);
    });
  }

  async markSuppressed(
    deliveryId: string,
    reason: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(deliveryId, 'deliveryId');
    const resolvedReason = assertNonEmpty(reason, 'reason');
    const ts = now ?? this.now();

    const filter: DocumentFilter<DeliveryDoc> =
      leaseOwner !== undefined
        ? {
            $and: [
              { deliveryId: { $eq: id } },
              { leaseOwner: { $eq: leaseOwner } },
              { status: { $in: ['pending', 'retry'] as DeliveryStatus[] } },
            ],
          }
        : { deliveryId: { $eq: id } };

    const updated = await this.docs.updateOne<DeliveryDoc>(
      EVENT_DELIVERIES_COLLECTION,
      filter,
      {
        $set: {
          status: 'suppressed',
          reason: resolvedReason,
          deliveryUpdatedAt: ts,
        },
        $unset: {
          leaseOwner: 1,
          leaseExpiresAt: 1,
        },
      },
    );
    if (!updated) {
      if (leaseOwner !== undefined) {
        throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
      }
      throw new Error(`Delivery "${id}" not found`);
    }
    return docToDeliveryRecord(updated);
  }

  async markRejected(
    deliveryId: string,
    reason: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(deliveryId, 'deliveryId');
    const resolvedReason = assertNonEmpty(reason, 'reason');
    const ts = now ?? this.now();

    const filter: DocumentFilter<DeliveryDoc> =
      leaseOwner !== undefined
        ? {
            $and: [
              { deliveryId: { $eq: id } },
              { leaseOwner: { $eq: leaseOwner } },
              { status: { $in: ['pending', 'retry'] as DeliveryStatus[] } },
            ],
          }
        : { deliveryId: { $eq: id } };

    const updated = await this.docs.updateOne<DeliveryDoc>(
      EVENT_DELIVERIES_COLLECTION,
      filter,
      {
        $set: {
          status: 'rejected',
          reason: resolvedReason,
          retentionUntil: ts + this.defaultRetentionMs,
          deliveryUpdatedAt: ts,
        },
        $unset: {
          leaseOwner: 1,
          leaseExpiresAt: 1,
        },
      },
    );
    if (!updated) {
      if (leaseOwner !== undefined) {
        throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
      }
      throw new Error(`Delivery "${id}" not found`);
    }
    return docToDeliveryRecord(updated);
  }

  async markFailed(deliveryId: string, input: MarkFailedInput): Promise<DeliveryRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(deliveryId, 'deliveryId');
    const ts = input.now ?? this.now();
    const retryable = input.retryable ?? true;
    const leaseOwner = input.leaseOwner;

    return this.withLock(async () => {
      const existing = await this.findDeliveryDocById(id);
      if (!existing) {
        throw new Error(`Delivery "${id}" not found`);
      }
      if (
        leaseOwner !== undefined &&
        (existing.leaseOwner !== leaseOwner ||
          (existing.status !== 'pending' && existing.status !== 'retry'))
      ) {
        throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
      }

      const filter: DocumentFilter<DeliveryDoc> =
        leaseOwner !== undefined
          ? {
              $and: [
                { deliveryId: { $eq: id } },
                { leaseOwner: { $eq: leaseOwner } },
                { status: { $in: ['pending', 'retry'] as DeliveryStatus[] } },
              ],
            }
          : { deliveryId: { $eq: id } };

      // If claimed, claimDelivery already incremented attempts; otherwise advance now.
      const attempts = existing.leaseOwner !== undefined ? existing.attempts : existing.attempts + 1;

      if (ts >= existing.expiresAt) {
        const updated = await this.docs.updateOne<DeliveryDoc>(
          EVENT_DELIVERIES_COLLECTION,
          filter,
          {
            $set: {
              status: 'expired',
              attempts,
              reason: 'ttl_expired',
              lastError: input.error,
              retentionUntil: ts + this.defaultRetentionMs,
              deliveryUpdatedAt: ts,
            },
            $unset: {
              leaseOwner: 1,
              leaseExpiresAt: 1,
            },
          },
        );
        if (!updated) {
          throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
        }
        return docToDeliveryRecord(updated);
      }

      if (!retryable || attempts >= existing.maxAttempts) {
        const updated = await this.docs.updateOne<DeliveryDoc>(
          EVENT_DELIVERIES_COLLECTION,
          filter,
          {
            $set: {
              status: 'dead_letter',
              attempts,
              reason: input.reason ?? (retryable ? 'max_attempts_exceeded' : 'non_retryable'),
              lastError: input.error,
              retentionUntil: ts + this.defaultRetentionMs,
              deliveryUpdatedAt: ts,
            },
            $unset: {
              leaseOwner: 1,
              leaseExpiresAt: 1,
            },
          },
        );
        if (!updated) {
          throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
        }
        return docToDeliveryRecord(updated);
      }

      const backoffMs = this.computeBackoffMs(attempts);
      const updated = await this.docs.updateOne<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        filter,
        {
          $set: {
            status: 'retry',
            attempts,
            nextAttemptAt: ts + backoffMs,
            lastError: input.error,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            deliveryUpdatedAt: ts,
          },
          $unset: {
            leaseOwner: 1,
            leaseExpiresAt: 1,
          },
        },
      );
      if (!updated) {
        throw new Error(`Delivery "${id}" lease is no longer held by "${leaseOwner}"`);
      }
      return docToDeliveryRecord(updated);
    });
  }

  async sweep(input: SweepInput): Promise<SweepResult> {
    await this.ensureSchema();
    const workerId = assertNonEmpty(input.workerId, 'workerId');
    const leaseMs = assertPositiveFinite(input.leaseMs, 'leaseMs');
    const limit = input.limit ?? DEFAULT_SWEEP_LIMIT;
    const ts = input.now ?? this.now();

    const reconciledEventIds: string[] = [];
    const pendingEvents = await this.docs.find<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { fanoutState: { $eq: 'pending' } },
      { sort: { receivedAt: 1 } },
    );

    for (const eventDoc of pendingEvents) {
      const subscriptions = await input.resolveSubscriptions(eventDoc.event);
      await this.fanoutEvent(eventDoc.eventId, subscriptions, {
        now: ts,
        ...(input.beforeMarkReconciled
          ? { beforeMarkReconciled: input.beforeMarkReconciled }
          : {}),
      });
      reconciledEventIds.push(eventDoc.eventId);
    }

    const expiredDeliveryIds: string[] = [];
    const overdueDocs = await this.docs.find<DeliveryDoc>(
      EVENT_DELIVERIES_COLLECTION,
      {
        status: { $in: ['pending', 'retry'] as DeliveryStatus[] },
        expiresAt: { $lte: ts },
      },
    );

    for (const doc of overdueDocs) {
      const updated = await this.docs.updateOne<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        {
          deliveryId: { $eq: doc.deliveryId },
          status: { $in: ['pending', 'retry'] as DeliveryStatus[] },
          expiresAt: { $lte: ts },
        },
        {
          $set: {
            status: 'expired',
            reason: 'ttl_expired',
            retentionUntil: ts + this.defaultRetentionMs,
            deliveryUpdatedAt: ts,
          },
          $unset: {
            leaseOwner: 1,
            leaseExpiresAt: 1,
          },
        },
      );
      if (updated) {
        expiredDeliveryIds.push(doc.deliveryId);
      }
    }

    const claimedDeliveries: DeliveryRecord[] = [];
    const dueDocs = await this.docs.find<DeliveryDoc>(
      EVENT_DELIVERIES_COLLECTION,
      {
        status: { $in: ['pending', 'retry'] as DeliveryStatus[] },
        nextAttemptAt: { $lte: ts },
        expiresAt: { $gt: ts },
        $or: [
          { leaseExpiresAt: { $exists: false } },
          { leaseExpiresAt: { $lte: ts } },
        ],
      },
      { sort: { nextAttemptAt: 1 }, limit },
    );

    for (const doc of dueDocs) {
      const claimed = await this.claimDelivery({
        deliveryId: doc.deliveryId,
        workerId,
        leaseMs,
        now: ts,
      });
      if (claimed) {
        claimedDeliveries.push(claimed);
      }
    }

    return {
      reconciledEventIds,
      expiredDeliveryIds,
      claimedDeliveries,
    };
  }

  async replayDelivery(
    deliveryId: string,
    actorId: string,
    now?: number,
  ): Promise<DeliveryRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(deliveryId, 'deliveryId');
    const actor = assertNonEmpty(actorId, 'actorId');
    const ts = now ?? this.now();

    const original = await this.findDeliveryDocById(id);
    if (!original) {
      throw new Error(`Delivery "${id}" not found`);
    }
    if (!REPLAYABLE_STATUSES.has(original.status)) {
      throw new Error(
        `Delivery "${id}" in status "${original.status}" cannot be replayed (allowed: dead_letter, expired, rejected)`,
      );
    }

    const newDeliveryId = `dlv_${randomUUID()}`;
    const doc = await this.docs.insertOne<DeliveryDoc>(EVENT_DELIVERIES_COLLECTION, {
      deliveryId: newDeliveryId,
      dedupDeliveryKey: replayDeliveryKey(newDeliveryId),
      eventId: original.eventId,
      tenantId: original.tenantId,
      projectId: original.projectId,
      subscriptionId: original.subscriptionId,
      status: 'pending',
      attempts: 0,
      maxAttempts: original.maxAttempts,
      nextAttemptAt: ts,
      expiresAt: ts + this.defaultTtlMs,
      replayedFromDeliveryId: original.deliveryId,
      replayedBy: actor,
      deliveryCreatedAt: ts,
      deliveryUpdatedAt: ts,
    });
    return docToDeliveryRecord(doc);
  }

  async expirePendingDeliveriesForSubscription(
    projectId: string,
    subscriptionId: string,
    reason = 'subscription_deleted',
    now?: number,
  ): Promise<number> {
    await this.ensureSchema();
    const ts = now ?? this.now();
    const docs = await this.docs.find<DeliveryDoc>(EVENT_DELIVERIES_COLLECTION, {
      $and: [
        { projectId: { $eq: projectId } },
        { subscriptionId: { $eq: subscriptionId } },
        { status: { $in: ['pending', 'retry'] } },
      ],
    });
    let expiredCount = 0;
    for (const doc of docs) {
      const updated = await this.docs.updateOne<DeliveryDoc>(
        EVENT_DELIVERIES_COLLECTION,
        {
          $and: [
            { deliveryId: { $eq: doc.deliveryId } },
            { status: { $in: ['pending', 'retry'] } },
          ],
        },
        {
          $set: {
            status: 'expired',
            reason,
            deliveryUpdatedAt: ts,
            retentionUntil: ts + this.defaultRetentionMs,
          },
          $unset: {
            leaseOwner: 1,
            leaseExpiresAt: 1,
          },
        },
      );
      if (updated) {
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  async listDeliveries(filter: ListDeliveriesFilter = {}): Promise<DeliveryRecord[]> {
    await this.ensureSchema();
    const clauses: DocumentFilter<DeliveryDoc>[] = [];

    if (filter.eventId !== undefined) {
      clauses.push({ eventId: { $eq: filter.eventId } });
    }
    if (filter.tenantId !== undefined) {
      clauses.push({ tenantId: { $eq: filter.tenantId } });
    }
    if (filter.projectId !== undefined) {
      clauses.push({ projectId: { $eq: filter.projectId } });
    }
    if (filter.subscriptionId !== undefined) {
      clauses.push({ subscriptionId: { $eq: filter.subscriptionId } });
    }
    if (filter.status !== undefined) {
      if (typeof filter.status === 'string') {
        clauses.push({ status: { $eq: filter.status } });
      } else {
        clauses.push({ status: { $in: [...filter.status] } });
      }
    }

    const query: DocumentFilter<DeliveryDoc> =
      clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { $and: clauses };

    const docs = await this.docs.find<DeliveryDoc>(EVENT_DELIVERIES_COLLECTION, query, {
      sort: { deliveryCreatedAt: 1 },
      ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
    });
    return docs.map(docToDeliveryRecord);
  }

  async findRecentEvents(query: FindRecentEventsQuery): Promise<RecentEventMatch[]> {
    await this.ensureSchema();
    const eventType = assertNonEmpty(query.eventType, 'eventType');
    const correlationKey = assertNonEmpty(query.correlationKey, 'correlationKey');
    const sinceMs = query.sinceMs ?? 0;
    const limit =
      query.limit !== undefined && Number.isInteger(query.limit) && query.limit > 0
        ? Math.min(query.limit, 500)
        : 50;

    const docs = await this.docs.find<EventInboxDoc>(
      EVENT_INBOX_COLLECTION,
      { receivedAt: { $gte: sinceMs } },
      { sort: { receivedAt: -1 } },
    );

    const allowedSourceSet =
      query.allowedSources === undefined
        ? undefined
        : query.allowedSources instanceof Set
          ? query.allowedSources
          : new Set(query.allowedSources);

    const matches: RecentEventMatch[] = [];
    for (const doc of docs) {
      if (doc.event.type !== eventType) {
        continue;
      }
      if (query.tenantId !== undefined && doc.event.tenantId !== query.tenantId) {
        continue;
      }
      if (query.projectId !== undefined) {
        const matchesProject = doc.event.projectId === query.projectId;
        const matchesAuthorizedProjectless =
          doc.event.projectId === undefined &&
          allowedSourceSet !== undefined &&
          allowedSourceSet.has(doc.event.source);
        if (!matchesProject && !matchesAuthorizedProjectless) {
          continue;
        }
      }
      if (!eventMatchesCorrelationKey(doc.event, correlationKey)) {
        continue;
      }
      matches.push({
        tenantId: doc.event.tenantId,
        projectId: doc.event.projectId ?? query.projectId ?? '',
        eventType: doc.event.type,
        correlationKey,
        eventId: doc.eventId,
        ...(doc.event.data !== undefined ? { payload: doc.event.data } : {}),
        receivedAtMs: doc.receivedAt,
      });
      if (matches.length >= limit) {
        break;
      }
    }
    return matches;
  }
}
