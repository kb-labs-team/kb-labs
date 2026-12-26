/**
 * Durable outbox backed by platform.storage for Marketplace Registry events
 * (ADR-0069 / S-432.1–.2).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ICache, ILogger, IStorage } from '@kb-labs/core-platform';
import type {
  MarketplaceOutboxEventType,
  MarketplaceOutboxRecord,
  MarketplaceOutboxStatus,
} from '@kb-labs/marketplace-registry-contracts';

const DEFAULT_STORAGE_PREFIX = 'marketplace-registry';
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_CLAIM_LIMIT = 100;
const DEFAULT_STAGED_ORPHAN_TTL_MS = 5 * 60_000;
const RECLAIM_LOCK_TTL_MS = 5_000;
const LEASE_RELEASE_SAFETY_MARGIN_MS = 1_000;

export const OUTBOX_LEASE_LOST_CODE = 'OUTBOX_LEASE_LOST';

export type OutboxRecordStatus = MarketplaceOutboxStatus | 'staged' | 'processing';

export interface OutboxRecordWithRetry extends Omit<MarketplaceOutboxRecord, 'status'> {
  status: OutboxRecordStatus;
  nextRetryAt?: string;
  claimedBy?: string;
  claimedUntilMs?: number;
  claimToken?: string;
}

export interface PendingOutboxRecord extends MarketplaceOutboxRecord {
  status: 'pending';
  nextRetryAt?: string;
}

interface OutboxLeaseEntry {
  owner: string;
  token: string;
  expiresAtMs: number;
}

export interface MarketplaceOutboxStoreOptions {
  storage: IStorage;
  /**
   * Optional shared cache providing atomic `setIfNotExists` (e.g. Redis) for
   * multi-replica lease fencing across processes sharing the same storage.
   */
  cache?: ICache;
  storagePrefix?: string;
  logger?: ILogger;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  defaultLeaseMs?: number;
  stagedOrphanTtlMs?: number;
}

export interface EnqueueOutboxInput {
  eventType: MarketplaceOutboxEventType;
  eventId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  createdAt?: string;
}

export interface OutboxDrainOptions {
  workerId?: string;
  limit?: number;
  leaseMs?: number;
  nowMs?: number;
}

export interface OutboxDrainResult {
  dispatched: number;
  failed: number;
  errors: Array<{ id: string; error: string }>;
}

export interface StagedOutboxReconcileResult {
  activated: number;
  expired: number;
  pending: number;
}

export interface ActivateStagedOptions {
  payload?: Record<string, unknown>;
  createdAt?: string;
}

export type StagedOutboxConfirmation =
  | boolean
  | {
      committed: true;
      payload?: Record<string, unknown>;
      createdAt?: string;
    };

export function isOutboxLeaseLostError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === OUTBOX_LEASE_LOST_CODE
  );
}

// Serializes read-modify-write transitions per (IStorage instance, record id)
// within a single process so concurrent store instances sharing the same
// storage cannot race even when no shared ICache is configured.
const STORAGE_RECORD_LOCKS = new WeakMap<IStorage, Map<string, Promise<void>>>();

async function withStorageRecordLock<T>(
  storage: IStorage,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let locks = STORAGE_RECORD_LOCKS.get(storage);
  if (!locks) {
    locks = new Map<string, Promise<void>>();
    STORAGE_RECORD_LOCKS.set(storage, locks);
  }

  const previous = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  locks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

function createLeaseLostError(
  id: string,
  workerId: string,
  actualOwner: string | undefined,
  actualStatus: OutboxRecordStatus,
): Error {
  return Object.assign(
    new Error(
      `Outbox lease lost for ${id}: worker '${workerId}' does not own lease (status='${actualStatus}', claimedBy='${actualOwner ?? ''}')`,
    ),
    {
      code: OUTBOX_LEASE_LOST_CODE,
      statusCode: 409,
    },
  );
}

function toPendingRecord(record: OutboxRecordWithRetry): PendingOutboxRecord {
  return {
    id: record.id,
    eventType: record.eventType,
    eventId: record.eventId,
    idempotencyKey: record.idempotencyKey,
    payload: record.payload,
    status: 'pending',
    attempts: record.attempts,
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    createdAt: record.createdAt,
    ...(record.dispatchedAt !== undefined ? { dispatchedAt: record.dispatchedAt } : {}),
    ...(record.nextRetryAt !== undefined ? { nextRetryAt: record.nextRetryAt } : {}),
  };
}

function isRetryDue(record: OutboxRecordWithRetry, nowMs: number): boolean {
  if (!record.nextRetryAt) { return true; }
  const retryAtMs = Date.parse(record.nextRetryAt);
  return Number.isNaN(retryAtMs) || retryAtMs <= nowMs;
}

function isClaimable(record: OutboxRecordWithRetry, nowMs: number): boolean {
  if (record.status === 'pending') {
    return isRetryDue(record, nowMs);
  }
  if (record.status === 'processing') {
    return (record.claimedUntilMs ?? 0) <= nowMs;
  }
  return false;
}

export class MarketplaceOutboxStore {
  private readonly storage: IStorage;
  private readonly cache?: ICache;
  private readonly outboxPrefix: string;
  private readonly log?: ILogger;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly defaultLeaseMs: number;
  private readonly stagedOrphanTtlMs: number;

  constructor(opts: MarketplaceOutboxStoreOptions) {
    this.storage = opts.storage;
    this.cache = opts.cache;
    const storagePrefix = (opts.storagePrefix ?? DEFAULT_STORAGE_PREFIX).replace(/\/+$/, '');
    this.outboxPrefix = `${storagePrefix}/outbox`;
    this.log = opts.logger;
    this.maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.defaultLeaseMs = opts.defaultLeaseMs ?? DEFAULT_LEASE_MS;
    this.stagedOrphanTtlMs = opts.stagedOrphanTtlMs ?? DEFAULT_STAGED_ORPHAN_TTL_MS;
  }

  /**
   * Durably append an outbox record idempotently by `idempotencyKey`.
   * If a record for that key already exists, returns it without duplicating.
   */
  async enqueue(input: EnqueueOutboxInput): Promise<OutboxRecordWithRetry> {
    return this.enqueueWithStatus(input, 'pending');
  }

  /**
   * Persist an outbox intent in `'staged'` status BEFORE mutating the primary
   * registry entry. Staged records are invisible to `listPending()` and
   * `claimPending()` until promoted via `activateStaged()` (or reconciled
   * after a crash against the persisted registry entry).
   */
  async enqueueStaged(input: EnqueueOutboxInput): Promise<OutboxRecordWithRetry> {
    return this.enqueueWithStatus(input, 'staged');
  }

  /**
   * Atomically promote a `'staged'` outbox record to `'pending'`.
   * Idempotent if the record has already progressed beyond `'staged'`.
   * When `authoritative` is provided, binds the activated record's payload and
   * timestamp strictly to the winning committed state.
   */
  async activateStaged(
    idempotencyKey: string,
    authoritative?: ActivateStagedOptions,
  ): Promise<OutboxRecordWithRetry> {
    const id = this.idFromKey(idempotencyKey);
    return withStorageRecordLock(this.storage, id, async () => {
      const record = await this.requireRecord(id);
      if (record.status !== 'staged') {
        return record;
      }
      const activated: OutboxRecordWithRetry = {
        id: record.id,
        eventType: record.eventType,
        eventId: record.eventId,
        idempotencyKey: record.idempotencyKey,
        payload: authoritative?.payload ?? record.payload,
        status: 'pending',
        attempts: record.attempts,
        ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
        createdAt: authoritative?.createdAt ?? record.createdAt,
      };
      await this.writeRecord(activated);
      return activated;
    });
  }

  /**
   * Reconcile `'staged'` intents against durable state.
   * Confirmed intents are promoted to `'pending'` (overwriting payload/createdAt
   * when `confirmCommitted` returns authoritative committed metadata). Unconfirmed
   * intents older than `stagedOrphanTtlMs` are pruned as orphaned pre-commit records.
   */
  async reconcileStaged(
    confirmCommitted: (record: OutboxRecordWithRetry) => Promise<StagedOutboxConfirmation>,
    nowMs: number = Date.now(),
  ): Promise<StagedOutboxReconcileResult> {
    const staged = await this.listStaged();
    let activated = 0;
    let expired = 0;
    let pending = 0;

    for (const record of staged) {
      const confirmation = await confirmCommitted(record);
      const isCommitted = typeof confirmation === 'boolean' ? confirmation : confirmation.committed;
      if (isCommitted) {
        const authoritative = typeof confirmation === 'boolean' ? undefined : confirmation;
        const promoted = await withStorageRecordLock(this.storage, record.id, async () => {
          const current = await this.readRecord(record.id);
          if (!current || current.status !== 'staged') { return false; }
          await this.writeRecord({
            id: current.id,
            eventType: current.eventType,
            eventId: current.eventId,
            idempotencyKey: current.idempotencyKey,
            payload: authoritative?.payload ?? current.payload,
            status: 'pending',
            attempts: current.attempts,
            ...(current.lastError !== undefined ? { lastError: current.lastError } : {}),
            createdAt: authoritative?.createdAt ?? current.createdAt,
          });
          return true;
        });
        if (promoted) {
          activated += 1;
        }
        continue;
      }

      const createdAtMs = Date.parse(record.createdAt);
      const isOrphanExpired =
        Number.isFinite(createdAtMs) && nowMs - createdAtMs >= this.stagedOrphanTtlMs;
      if (isOrphanExpired) {
        const removed = await withStorageRecordLock(this.storage, record.id, async () => {
          const current = await this.readRecord(record.id);
          if (!current || current.status !== 'staged') { return false; }
          await this.storage.delete(this.recordPath(current.id));
          return true;
        });
        if (removed) {
          expired += 1;
        }
        continue;
      }

      pending += 1;
    }

    return { activated, expired, pending };
  }

  async listStaged(): Promise<OutboxRecordWithRetry[]> {
    const records = await this.listAll();
    return records.filter((record) => record.status === 'staged');
  }

  async listPending(nowMs: number = Date.now()): Promise<PendingOutboxRecord[]> {
    const records = await this.listAll();
    return records
      .filter((record) => record.status === 'pending' && isRetryDue(record, nowMs))
      .map(toPendingRecord);
  }

  /**
   * Atomically claim up to `limit` due `'pending'` or lease-expired
   * `'processing'` records for `workerId`.
   */
  async claimPending(
    limit: number,
    workerId: string,
    leaseMs: number = this.defaultLeaseMs,
    nowMs: number = Date.now(),
  ): Promise<OutboxRecordWithRetry[]> {
    if (!workerId || workerId.trim().length === 0) {
      throw Object.assign(new Error('Outbox workerId must be a non-empty string'), {
        code: 'INVALID_WORKER_ID',
        statusCode: 400,
      });
    }
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw Object.assign(new Error('Outbox leaseMs must be a positive number'), {
        code: 'INVALID_LEASE_DURATION',
        statusCode: 400,
      });
    }
    if (limit <= 0) {
      return [];
    }

    const candidates = (await this.listAll()).filter((record) => isClaimable(record, nowMs));
    const claimed: OutboxRecordWithRetry[] = [];

    for (const candidate of candidates) {
      if (claimed.length >= limit) { break; }
      const record = await this.tryClaimRecord(candidate.id, workerId, leaseMs, nowMs);
      if (record) {
        claimed.push(record);
      }
    }

    return claimed;
  }

  async markDispatched(
    id: string,
    workerId?: string,
    nowIso?: string,
  ): Promise<OutboxRecordWithRetry> {
    return withStorageRecordLock(this.storage, id, async () => {
      const record = await this.requireRecord(id);
      if (workerId !== undefined && (record.status !== 'processing' || record.claimedBy !== workerId)) {
        throw createLeaseLostError(id, workerId, record.claimedBy, record.status);
      }
      const updated: OutboxRecordWithRetry = {
        id: record.id,
        eventType: record.eventType,
        eventId: record.eventId,
        idempotencyKey: record.idempotencyKey,
        payload: record.payload,
        status: 'dispatched',
        attempts: record.attempts + 1,
        createdAt: record.createdAt,
        dispatchedAt: nowIso ?? new Date().toISOString(),
      };
      const parsedNowMs = nowIso !== undefined ? Date.parse(nowIso) : Number.NaN;
      const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
      await this.writeRecord(updated);
      return updated;
    });
  }

  async markRetryableFailure(
    id: string,
    err: unknown,
    workerId?: string,
    nowMs: number = Date.now(),
  ): Promise<OutboxRecordWithRetry> {
    const error = err instanceof Error ? err.message : String(err);
    return withStorageRecordLock(this.storage, id, async () => {
      const record = await this.requireRecord(id);
      if (workerId !== undefined && (record.status !== 'processing' || record.claimedBy !== workerId)) {
        throw createLeaseLostError(id, workerId, record.claimedBy, record.status);
      }
      const attempts = record.attempts + 1;
      const isTerminal = attempts >= this.maxAttempts;
      const baseRecord: OutboxRecordWithRetry = {
        id: record.id,
        eventType: record.eventType,
        eventId: record.eventId,
        idempotencyKey: record.idempotencyKey,
        payload: record.payload,
        status: isTerminal ? 'failed' : 'pending',
        attempts,
        lastError: error,
        createdAt: record.createdAt,
      };
      const updated: OutboxRecordWithRetry = isTerminal
        ? baseRecord
        : {
            ...baseRecord,
            nextRetryAt: new Date(
              nowMs + Math.min(this.baseBackoffMs * 2 ** (attempts - 1), this.maxBackoffMs),
            ).toISOString(),
          };
      await this.writeRecord(updated);
      return updated;
    });
  }

  async markFailed(
    id: string,
    error: string,
    nowMs: number = Date.now(),
    workerId?: string,
  ): Promise<OutboxRecordWithRetry> {
    return this.markRetryableFailure(id, error, workerId, nowMs);
  }

  async drain(
    dispatcher: (record: OutboxRecordWithRetry) => Promise<void>,
    optsOrNowMs?: number | OutboxDrainOptions,
  ): Promise<OutboxDrainResult> {
    const opts: OutboxDrainOptions =
      typeof optsOrNowMs === 'number' ? { nowMs: optsOrNowMs } : (optsOrNowMs ?? {});
    const fixedNowMs = opts.nowMs;
    const claimNowMs = fixedNowMs ?? Date.now();
    const limit = opts.limit ?? DEFAULT_CLAIM_LIMIT;
    const leaseMs = opts.leaseMs ?? this.defaultLeaseMs;
    const workerId = opts.workerId ?? `marketplace-outbox-${process.pid}-${randomUUID().slice(0, 8)}`;

    const claimed = await this.claimPending(limit, workerId, leaseMs, claimNowMs);
    let dispatched = 0;
    let failed = 0;
    const errors: Array<{ id: string; error: string }> = [];

    for (const record of claimed) {
      try {
        await dispatcher(record);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failureNowMs = fixedNowMs ?? Date.now();
        try {
          await this.markRetryableFailure(record.id, err, workerId, failureNowMs);
        } catch (fenceErr) {
          if (isOutboxLeaseLostError(fenceErr)) {
            this.log?.warn('Marketplace outbox lease lost before recording failure', {
              outboxId: record.id,
              workerId,
              error: fenceErr instanceof Error ? fenceErr.message : String(fenceErr),
            });
            continue;
          }
          throw fenceErr;
        }
        failed += 1;
        errors.push({ id: record.id, error: message });
        this.log?.warn('Marketplace outbox dispatch failed', {
          outboxId: record.id,
          eventType: record.eventType,
          workerId,
          error: message,
        });
        continue;
      }

      const dispatchNowMs = fixedNowMs ?? Date.now();
      try {
        await this.markDispatched(record.id, workerId, new Date(dispatchNowMs).toISOString());
        dispatched += 1;
      } catch (fenceErr) {
        if (isOutboxLeaseLostError(fenceErr)) {
          this.log?.warn('Marketplace outbox lease lost before marking dispatched', {
            outboxId: record.id,
            workerId,
            error: fenceErr instanceof Error ? fenceErr.message : String(fenceErr),
          });
          continue;
        }
        throw fenceErr;
      }
    }

    return { dispatched, failed, errors };
  }

  private async enqueueWithStatus(
    input: EnqueueOutboxInput,
    status: 'staged' | 'pending',
  ): Promise<OutboxRecordWithRetry> {
    const id = this.idFromKey(input.idempotencyKey);
    return withStorageRecordLock(this.storage, id, async () => {
      const existing = await this.readRecord(id);
      if (existing) {
        return existing;
      }

      const record: OutboxRecordWithRetry = {
        id,
        eventType: input.eventType,
        eventId: input.eventId ?? randomUUID(),
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        status,
        attempts: 0,
        createdAt: input.createdAt ?? new Date().toISOString(),
      };
      await this.writeRecord(record);
      return record;
    });
  }

  private async tryClaimRecord(
    id: string,
    workerId: string,
    leaseMs: number,
    nowMs: number,
  ): Promise<OutboxRecordWithRetry | null> {
    return withStorageRecordLock(this.storage, id, async () => {
      const initial = await this.readRecord(id);
      if (!initial || !isClaimable(initial, nowMs)) {
        return null;
      }

      const claimedUntilMs = nowMs + leaseMs;
      if (!this.cache) {
        const claimed: OutboxRecordWithRetry = {
          ...initial,
          status: 'processing',
          claimedBy: workerId,
          claimedUntilMs,
        };
        await this.writeRecord(claimed);
        return claimed;
      }

      // ICache lacks atomic compare-and-delete, so any get -> check -> delete
      // sequence can wipe a replacement lease acquired in between. Instead,
      // scope cache leases by record `attempts` and rely on TTL expiration plus
      // durable record status/attempt transitions — never call cache.delete.
      const leaseKey = this.leaseCacheKey(id, initial.attempts);
      const claimToken = randomUUID();
      const leaseEntry: OutboxLeaseEntry = {
        owner: workerId,
        token: claimToken,
        expiresAtMs: claimedUntilMs,
      };

      const acquired = await this.cache.setIfNotExists(leaseKey, leaseEntry, leaseMs);
      if (acquired) {
        return this.commitClaimWithLease(id, workerId, initial.attempts, claimedUntilMs, claimToken, nowMs);
      }

      const existingLease = await this.cache.get<OutboxLeaseEntry>(leaseKey);
      if (existingLease && existingLease.expiresAtMs > nowMs) {
        return null;
      }

      // Key reclaim locks by the expired claim's unique token so concurrent
      // reclaimers contend on the same key while later reclaims of a newer
      // claim use a fresh key without needing cache.delete.
      const reclaimKey = `${leaseKey}:reclaim:${initial.claimToken ?? 'none'}`;
      const reclaimToken = randomUUID();
      const reclaimEntry = { token: reclaimToken, expiresAtMs: nowMs + RECLAIM_LOCK_TTL_MS };
      const reclaiming = await this.cache.setIfNotExists(
        reclaimKey,
        reclaimEntry,
        RECLAIM_LOCK_TTL_MS,
      );
      if (!reclaiming) {
        return null;
      }

      const current = await this.readRecord(id);
      if (
        !current ||
        !isClaimable(current, nowMs) ||
        current.attempts !== initial.attempts ||
        current.claimToken !== initial.claimToken
      ) {
        return null;
      }
      const currentLease = await this.cache.get<OutboxLeaseEntry>(leaseKey);
      if (currentLease && currentLease.expiresAtMs > nowMs) {
        return null;
      }
      const heldReclaim = await this.cache.get<{ token: string; expiresAtMs: number }>(reclaimKey);
      if (
        !heldReclaim ||
        heldReclaim.token !== reclaimToken ||
        heldReclaim.expiresAtMs - nowMs <= LEASE_RELEASE_SAFETY_MARGIN_MS
      ) {
        return null;
      }
      if (!currentLease) {
        const reacquired = await this.cache.setIfNotExists(leaseKey, leaseEntry, leaseMs);
        if (!reacquired) {
          return null;
        }
      } else {
        await this.cache.set(leaseKey, leaseEntry, leaseMs);
      }
      return this.commitClaimWithLease(id, workerId, initial.attempts, claimedUntilMs, claimToken, nowMs, {
        reclaimKey,
        reclaimToken,
      });
    });
  }

  private async commitClaimWithLease(
    id: string,
    workerId: string,
    expectedAttempts: number,
    claimedUntilMs: number,
    claimToken: string,
    nowMs: number,
    reclaimGuard?: { reclaimKey: string; reclaimToken: string },
  ): Promise<OutboxRecordWithRetry | null> {
    const current = await this.readRecord(id);
    if (!current || !isClaimable(current, nowMs) || current.attempts !== expectedAttempts) {
      return null;
    }
    if (reclaimGuard && this.cache) {
      const heldReclaim = await this.cache.get<{ token: string; expiresAtMs: number }>(
        reclaimGuard.reclaimKey,
      );
      if (
        !heldReclaim ||
        heldReclaim.token !== reclaimGuard.reclaimToken ||
        heldReclaim.expiresAtMs - nowMs <= LEASE_RELEASE_SAFETY_MARGIN_MS
      ) {
        return null;
      }
    }
    const claimed: OutboxRecordWithRetry = {
      ...current,
      status: 'processing',
      claimedBy: workerId,
      claimedUntilMs,
      claimToken,
    };
    await this.writeRecord(claimed);
    return claimed;
  }

  private leaseCacheKey(id: string, attempts: number): string {
    return `${this.outboxPrefix}:lease:${id}:attempt-${attempts}`;
  }

  private idFromKey(idempotencyKey: string): string {
    return `obx-${createHash('sha256').update(idempotencyKey, 'utf8').digest('hex')}`;
  }

  private recordPath(id: string): string {
    return `${this.outboxPrefix}/${id}.json`;
  }

  private async readRecord(id: string): Promise<OutboxRecordWithRetry | null> {
    const raw = await this.storage.read(this.recordPath(id));
    if (!raw) { return null; }
    return JSON.parse(raw.toString('utf8')) as OutboxRecordWithRetry;
  }

  private async requireRecord(id: string): Promise<OutboxRecordWithRetry> {
    const record = await this.readRecord(id);
    if (!record) {
      throw Object.assign(new Error(`Outbox record ${id} not found`), {
        code: 'OUTBOX_RECORD_NOT_FOUND',
        statusCode: 404,
      });
    }
    return record;
  }

  private async writeRecord(record: OutboxRecordWithRetry): Promise<void> {
    await this.storage.write(
      this.recordPath(record.id),
      Buffer.from(JSON.stringify(record, null, 2), 'utf8'),
    );
  }

  private async listAll(): Promise<OutboxRecordWithRetry[]> {
    const paths = await this.storage.list(`${this.outboxPrefix}/`);
    const records: OutboxRecordWithRetry[] = [];
    for (const path of paths) {
      if (!path.endsWith('.json')) { continue; }
      const raw = await this.storage.read(path);
      if (!raw) { continue; }
      records.push(JSON.parse(raw.toString('utf8')) as OutboxRecordWithRetry);
    }
    records.sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return a.createdAt < b.createdAt ? -1 : 1;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return records;
  }
}
