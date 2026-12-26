/**
 * Durable outbox backed by platform.storage for Marketplace Registry events
 * (ADR-0071 / S-441.1–.2).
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
export const OUTBOX_ATOMIC_WRITE_UNSUPPORTED_CODE = 'OUTBOX_ATOMIC_WRITE_UNSUPPORTED';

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
  eventType?: MarketplaceOutboxEventType;
  payload?: Record<string, unknown>;
  createdAt?: string;
}

export type StagedOutboxConfirmation =
  | boolean
  | {
      committed: true;
      payload?: Record<string, unknown>;
      createdAt?: string;
    }
  | {
      committed: false;
      uncertain?: boolean;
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

function createRecordNotFoundError(id: string): Error {
  return Object.assign(new Error(`Outbox record ${id} not found`), {
    code: 'OUTBOX_RECORD_NOT_FOUND',
    statusCode: 404,
  });
}

function requireWriteIfNotExists(
  storage: IStorage,
): (path: string, data: Buffer | string) => Promise<boolean> {
  if (typeof storage.writeIfNotExists !== 'function') {
    throw Object.assign(
      new Error(
        'Storage adapter does not support atomic writeIfNotExists required for monotonic outbox transitions.',
      ),
      {
        code: OUTBOX_ATOMIC_WRITE_UNSUPPORTED_CODE,
        statusCode: 501,
        hint: 'Configure a storage adapter that implements atomic writeIfNotExists (e.g. @kb-labs/adapters-fs, @kb-labs/adapters-s3, or InMemoryStorage).',
      },
    );
  }
  return storage.writeIfNotExists.bind(storage);
}

function deriveEventId(idempotencyKey: string): string {
  return `evt_${createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 32)}`;
}

function idFromPath(path: string): string | null {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base.endsWith('.json') ? base.slice(0, -5) : null;
}

function sortRecords(records: OutboxRecordWithRetry[]): OutboxRecordWithRetry[] {
  records.sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return records;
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
  private readonly claimsPrefix: string;
  private readonly stagedPrefix: string;
  private readonly pendingPrefix: string;
  private readonly dispatchedPrefix: string;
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
    this.claimsPrefix = `${this.outboxPrefix}/claims`;
    this.stagedPrefix = `${this.outboxPrefix}/staged`;
    this.pendingPrefix = `${this.outboxPrefix}/pending`;
    this.dispatchedPrefix = `${this.outboxPrefix}/dispatched`;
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
   * Atomically promote a `'staged'` outbox record to `'pending'` using
   * insert-only `writeIfNotExists` against `pending/<id>.json`.
   * Idempotent if the record has already progressed to `'pending'` or `'dispatched'`.
   * When `authoritative` includes `eventType` and `payload`, reconstructs the
   * pending record even if orphan cleanup already removed `staged/<id>.json`.
   */
  async activateStaged(
    idempotencyKey: string,
    authoritative?: ActivateStagedOptions,
  ): Promise<OutboxRecordWithRetry> {
    const result = await this.activateStagedInternal(idempotencyKey, authoritative);
    return result.record;
  }

  /**
   * Insert-only variant of `activateStaged()` that reports whether a new
   * `pending/` record was created.
   */
  async activateStagedWithStatus(
    idempotencyKey: string,
    authoritative?: ActivateStagedOptions,
  ): Promise<{ record: OutboxRecordWithRetry; created: boolean }> {
    return this.activateStagedInternal(idempotencyKey, authoritative);
  }

  /**
   * Return the deterministic storage record ID for an `idempotencyKey`.
   */
  recordIdForKey(idempotencyKey: string): string {
    return this.idFromKey(idempotencyKey);
  }

  /**
   * Return existing outbox record IDs in `pending/` and `dispatched/` so
   * callers reconciling external authoritative markers can skip already-known
   * keys without per-record reads.
   */
  async listKnownActiveOrDispatchedIds(): Promise<Set<string>> {
    const [dispatchedIds, pendingIds] = await Promise.all([
      this.listIds(this.dispatchedPrefix),
      this.listIds(this.pendingPrefix),
    ]);
    for (const id of pendingIds) {
      dispatchedIds.add(id);
    }
    return dispatchedIds;
  }

  /**
   * Reconcile `'staged'` intents against durable state.
   * Confirmed intents are promoted to `'pending'` via insert-only creation
   * (binding payload/createdAt to authoritative committed metadata when returned).
   * Unconfirmed intents older than `stagedOrphanTtlMs` prune ONLY `staged/<id>.json`.
   */
  async reconcileStaged(
    confirmCommitted: (record: OutboxRecordWithRetry) => Promise<StagedOutboxConfirmation>,
    nowMs: number = Date.now(),
  ): Promise<StagedOutboxReconcileResult> {
    const staged = await this.listStaged();
    const dispatchedIds = await this.listIds(this.dispatchedPrefix);
    const pendingIds = await this.listIds(this.pendingPrefix);
    let activated = 0;
    let expired = 0;
    let pending = 0;

    for (const record of staged) {
      if (dispatchedIds.has(record.id) || pendingIds.has(record.id)) {
        await this.deleteStagedBestEffort(record.id);
        continue;
      }

      let confirmation: StagedOutboxConfirmation;
      try {
        confirmation = await confirmCommitted(record);
      } catch (err) {
        this.log?.warn('Failed to confirm staged outbox record; preserving for retry', {
          outboxId: record.id,
          eventType: record.eventType,
          idempotencyKey: record.idempotencyKey,
          error: err instanceof Error ? err.message : String(err),
        });
        pending += 1;
        continue;
      }
      if (typeof confirmation !== 'boolean' && !confirmation.committed && confirmation.uncertain) {
        pending += 1;
        continue;
      }
      if (confirmation === true || (typeof confirmation !== 'boolean' && confirmation.committed)) {
        const authoritative = typeof confirmation === 'boolean' ? undefined : confirmation;
        const result = await this.activateStagedInternal(record.idempotencyKey, {
          eventType: record.eventType,
          payload: authoritative?.payload,
          createdAt: authoritative?.createdAt,
        });
        if (result.created) {
          activated += 1;
        }
        continue;
      }

      const createdAtMs = Date.parse(record.createdAt);
      const isOrphanExpired =
        Number.isFinite(createdAtMs) && nowMs - createdAtMs >= this.stagedOrphanTtlMs;
      if (isOrphanExpired) {
        const removed = await withStorageRecordLock(this.storage, record.id, async () => {
          if (await this.readDispatchedRecord(record.id)) {
            await this.deleteStagedBestEffort(record.id);
            return false;
          }
          if (await this.readPendingRecord(record.id)) {
            await this.deleteStagedBestEffort(record.id);
            return false;
          }
          const current = await this.readStagedRecord(record.id);
          if (!current) { return false; }
          await this.storage.delete(this.stagedPath(current.id));
          await this.deleteClaimBestEffort(current.id);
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
    const records = await this.listPrefix(this.stagedPrefix);
    return records.filter((record) => record.status === 'staged');
  }

  async listPending(nowMs: number = Date.now()): Promise<PendingOutboxRecord[]> {
    const dispatchedIds = await this.listIds(this.dispatchedPrefix);
    const records = await this.listPrefix(this.pendingPrefix);
    const active: PendingOutboxRecord[] = [];
    for (const record of records) {
      if (dispatchedIds.has(record.id)) {
        await this.deletePendingBestEffort(record.id);
        continue;
      }
      if (record.status === 'pending' && isRetryDue(record, nowMs)) {
        active.push(toPendingRecord(record));
      }
    }
    return active;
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

    const dispatchedIds = await this.listIds(this.dispatchedPrefix);
    const pendingRecords = await this.listPrefix(this.pendingPrefix);
    const candidates: OutboxRecordWithRetry[] = [];
    for (const record of pendingRecords) {
      if (dispatchedIds.has(record.id)) {
        await this.deletePendingBestEffort(record.id);
        continue;
      }
      if (isClaimable(record, nowMs)) {
        candidates.push(record);
      }
    }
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
    const writeIfNotExists = requireWriteIfNotExists(this.storage);
    return withStorageRecordLock(this.storage, id, async () => {
      const existingDispatched = await this.readDispatchedRecord(id);
      if (existingDispatched) {
        await this.deletePendingBestEffort(id);
        await this.deleteStagedBestEffort(id);
        if (workerId !== undefined) {
          throw createLeaseLostError(id, workerId, undefined, 'dispatched');
        }
        return existingDispatched;
      }
      const record = await this.readPendingRecord(id);
      if (!record) {
        throw createRecordNotFoundError(id);
      }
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
      // Create the permanent tombstone BEFORE deleting pending/ so a crash or
      // concurrent stale writer can never cause a second dispatch.
      const created = await writeIfNotExists(
        this.dispatchedPath(id),
        Buffer.from(JSON.stringify(updated, null, 2), 'utf8'),
      );
      if (!created) {
        const winner = await this.readDispatchedRecord(id);
        await this.deletePendingBestEffort(id);
        await this.deleteStagedBestEffort(id);
        if (workerId !== undefined) {
          throw createLeaseLostError(id, workerId, undefined, 'dispatched');
        }
        if (winner) {
          return winner;
        }
      }
      await this.deletePendingBestEffort(id);
      await this.deleteStagedBestEffort(id);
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
      const existingDispatched = await this.readDispatchedRecord(id);
      if (existingDispatched) {
        await this.deletePendingBestEffort(id);
        await this.deleteStagedBestEffort(id);
        if (workerId !== undefined) {
          throw createLeaseLostError(id, workerId, undefined, 'dispatched');
        }
        return existingDispatched;
      }
      const record = await this.readPendingRecord(id);
      if (!record) {
        throw createRecordNotFoundError(id);
      }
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
      await this.writePendingRecord(updated);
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

  private async activateStagedInternal(
    idempotencyKey: string,
    authoritative?: ActivateStagedOptions,
  ): Promise<{ record: OutboxRecordWithRetry; created: boolean }> {
    const writeIfNotExists = requireWriteIfNotExists(this.storage);
    const id = this.idFromKey(idempotencyKey);
    return withStorageRecordLock(this.storage, id, async () => {
      const dispatched = await this.readDispatchedRecord(id);
      if (dispatched) {
        await this.deleteStagedBestEffort(id);
        return { record: dispatched, created: false };
      }
      const existingPending = await this.readPendingRecord(id);
      if (existingPending) {
        await this.deleteStagedBestEffort(id);
        return { record: existingPending, created: false };
      }

      const staged = await this.readStagedRecord(id);
      const eventType = staged?.eventType ?? authoritative?.eventType;
      const payload = authoritative?.payload ?? staged?.payload;
      if (!eventType || !payload) {
        throw createRecordNotFoundError(id);
      }

      const activated: OutboxRecordWithRetry = {
        id,
        eventType,
        eventId: staged?.eventId ?? deriveEventId(idempotencyKey),
        idempotencyKey: staged?.idempotencyKey ?? idempotencyKey,
        payload,
        status: 'pending',
        attempts: staged?.attempts ?? 0,
        ...(staged?.lastError !== undefined ? { lastError: staged.lastError } : {}),
        createdAt: authoritative?.createdAt ?? staged?.createdAt ?? new Date().toISOString(),
      };

      const created = await writeIfNotExists(
        this.pendingPath(id),
        Buffer.from(JSON.stringify(activated, null, 2), 'utf8'),
      );
      await this.deleteStagedBestEffort(id);
      if (created) {
        return { record: activated, created: true };
      }

      const winningDispatched = await this.readDispatchedRecord(id);
      if (winningDispatched) {
        return { record: winningDispatched, created: false };
      }
      const winningPending = await this.readPendingRecord(id);
      if (winningPending) {
        return { record: winningPending, created: false };
      }
      return { record: activated, created: false };
    });
  }

  private async enqueueWithStatus(
    input: EnqueueOutboxInput,
    status: 'staged' | 'pending',
  ): Promise<OutboxRecordWithRetry> {
    const writeIfNotExists = requireWriteIfNotExists(this.storage);
    const id = this.idFromKey(input.idempotencyKey);
    return withStorageRecordLock(this.storage, id, async () => {
      const dispatched = await this.readDispatchedRecord(id);
      if (dispatched) {
        return dispatched;
      }
      const existingPending = await this.readPendingRecord(id);
      if (existingPending) {
        return existingPending;
      }
      const existingStaged = await this.readStagedRecord(id);
      if (existingStaged) {
        return existingStaged;
      }

      const record: OutboxRecordWithRetry = {
        id,
        eventType: input.eventType,
        eventId: input.eventId ?? deriveEventId(input.idempotencyKey),
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        status,
        attempts: 0,
        createdAt: input.createdAt ?? new Date().toISOString(),
      };
      const serialized = Buffer.from(JSON.stringify(record, null, 2), 'utf8');
      // Atomically elect the initial mode ('staged' vs 'pending') via a shared
      // insert-only claim record so concurrent enqueue() and enqueueStaged()
      // across independent storage clients cannot race past each other's checks.
      const claimed = await writeIfNotExists(this.claimPath(id), serialized);
      if (!claimed) {
        const winningDispatched = await this.readDispatchedRecord(id);
        if (winningDispatched) {
          return winningDispatched;
        }
        const winningPending = await this.readPendingRecord(id);
        if (winningPending) {
          return winningPending;
        }
        const winningStaged = await this.readStagedRecord(id);
        if (winningStaged) {
          return winningStaged;
        }
        const existingClaim = await this.readClaimRecord(id);
        if (existingClaim) {
          if (existingClaim.status === 'pending' && status === 'pending') {
            const materialized = await writeIfNotExists(
              this.pendingPath(id),
              Buffer.from(JSON.stringify(existingClaim, null, 2), 'utf8'),
            );
            if (materialized) {
              return existingClaim;
            }
            const lateDispatched = await this.readDispatchedRecord(id);
            if (lateDispatched) {
              return lateDispatched;
            }
            const latePending = await this.readPendingRecord(id);
            if (latePending) {
              return latePending;
            }
          }
          if (existingClaim.status === 'staged') {
            const preDispatched = await this.readDispatchedRecord(id);
            if (preDispatched) {
              return preDispatched;
            }
            const prePending = await this.readPendingRecord(id);
            if (prePending) {
              return prePending;
            }
            const materialized = await writeIfNotExists(
              this.stagedPath(id),
              Buffer.from(JSON.stringify(existingClaim, null, 2), 'utf8'),
            );
            if (materialized) {
              const postDispatched = await this.readDispatchedRecord(id);
              if (postDispatched) {
                await this.deleteStagedBestEffort(id);
                return postDispatched;
              }
              const postPending = await this.readPendingRecord(id);
              if (postPending) {
                await this.deleteStagedBestEffort(id);
                return postPending;
              }
              return existingClaim;
            }
            const lateDispatched = await this.readDispatchedRecord(id);
            if (lateDispatched) {
              return lateDispatched;
            }
            const latePending = await this.readPendingRecord(id);
            if (latePending) {
              return latePending;
            }
            const lateStaged = await this.readStagedRecord(id);
            if (lateStaged) {
              return lateStaged;
            }
            throw Object.assign(
              new Error(`Failed to materialize staged outbox record ${id} from existing claim`),
              { code: 'OUTBOX_STAGING_FAILED', statusCode: 500 },
            );
          }
          return existingClaim;
        }
      }

      const targetPath = status === 'staged' ? this.stagedPath(id) : this.pendingPath(id);
      const created = await writeIfNotExists(targetPath, serialized);
      if (created) {
        return record;
      }

      const winningDispatched = await this.readDispatchedRecord(id);
      if (winningDispatched) {
        return winningDispatched;
      }
      const winningPending = await this.readPendingRecord(id);
      if (winningPending) {
        return winningPending;
      }
      if (status === 'staged') {
        const winningStaged = await this.readStagedRecord(id);
        if (winningStaged) {
          return winningStaged;
        }
      }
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
      if (await this.readDispatchedRecord(id)) {
        await this.deletePendingBestEffort(id);
        return null;
      }
      const initial = await this.readPendingRecord(id);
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
        await this.writePendingRecord(claimed);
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

      if (await this.readDispatchedRecord(id)) {
        await this.deletePendingBestEffort(id);
        return null;
      }
      const current = await this.readPendingRecord(id);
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
    if (await this.readDispatchedRecord(id)) {
      await this.deletePendingBestEffort(id);
      return null;
    }
    const current = await this.readPendingRecord(id);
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
    await this.writePendingRecord(claimed);
    return claimed;
  }

  private leaseCacheKey(id: string, attempts: number): string {
    return `${this.outboxPrefix}:lease:${id}:attempt-${attempts}`;
  }

  private idFromKey(idempotencyKey: string): string {
    return `obx-${createHash('sha256').update(idempotencyKey, 'utf8').digest('hex')}`;
  }

  private claimPath(id: string): string {
    return `${this.claimsPrefix}/${id}.json`;
  }

  private stagedPath(id: string): string {
    return `${this.stagedPrefix}/${id}.json`;
  }

  private pendingPath(id: string): string {
    return `${this.pendingPrefix}/${id}.json`;
  }

  private dispatchedPath(id: string): string {
    return `${this.dispatchedPrefix}/${id}.json`;
  }

  private async readJsonRecord(path: string): Promise<OutboxRecordWithRetry | null> {
    const raw = await this.storage.read(path);
    if (!raw) { return null; }
    return JSON.parse(raw.toString('utf8')) as OutboxRecordWithRetry;
  }

  private async readClaimRecord(id: string): Promise<OutboxRecordWithRetry | null> {
    return this.readJsonRecord(this.claimPath(id));
  }

  private async readStagedRecord(id: string): Promise<OutboxRecordWithRetry | null> {
    return this.readJsonRecord(this.stagedPath(id));
  }

  private async readPendingRecord(id: string): Promise<OutboxRecordWithRetry | null> {
    return this.readJsonRecord(this.pendingPath(id));
  }

  private async readDispatchedRecord(id: string): Promise<OutboxRecordWithRetry | null> {
    return this.readJsonRecord(this.dispatchedPath(id));
  }

  private async writePendingRecord(record: OutboxRecordWithRetry): Promise<void> {
    await this.storage.write(
      this.pendingPath(record.id),
      Buffer.from(JSON.stringify(record, null, 2), 'utf8'),
    );
  }

  private async deleteClaimBestEffort(id: string): Promise<void> {
    try {
      await this.storage.delete(this.claimPath(id));
    } catch (err) {
      this.log?.warn('Failed to clean up outbox claim record', {
        outboxId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async deleteStagedBestEffort(id: string): Promise<void> {
    try {
      await this.storage.delete(this.stagedPath(id));
    } catch (err) {
      this.log?.warn('Failed to clean up staged outbox record', {
        outboxId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async deletePendingBestEffort(id: string): Promise<void> {
    try {
      await this.storage.delete(this.pendingPath(id));
    } catch (err) {
      this.log?.warn('Failed to clean up pending outbox record', {
        outboxId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async listIds(prefix: string): Promise<Set<string>> {
    const paths = await this.storage.list(`${prefix}/`);
    const ids = new Set<string>();
    for (const path of paths) {
      const id = idFromPath(path);
      if (id) {
        ids.add(id);
      }
    }
    return ids;
  }

  private async listPrefix(prefix: string): Promise<OutboxRecordWithRetry[]> {
    const paths = await this.storage.list(`${prefix}/`);
    const records: OutboxRecordWithRetry[] = [];
    for (const path of paths) {
      if (!path.endsWith('.json')) { continue; }
      const raw = await this.storage.read(path);
      if (!raw) { continue; }
      records.push(JSON.parse(raw.toString('utf8')) as OutboxRecordWithRetry);
    }
    return sortRecords(records);
  }
}
