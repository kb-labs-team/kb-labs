/**
 * Durable outbox backed by platform.storage for Marketplace Registry events
 * (ADR-0069 / S-432.1–.2).
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ILogger, IStorage } from '@kb-labs/core-platform';
import type {
  MarketplaceOutboxEventType,
  MarketplaceOutboxRecord,
} from '@kb-labs/marketplace-registry-contracts';

const DEFAULT_STORAGE_PREFIX = 'marketplace-registry';
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;

export interface OutboxRecordWithRetry extends MarketplaceOutboxRecord {
  nextRetryAt?: string;
}

export interface MarketplaceOutboxStoreOptions {
  storage: IStorage;
  storagePrefix?: string;
  logger?: ILogger;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface EnqueueOutboxInput {
  eventType: MarketplaceOutboxEventType;
  eventId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  createdAt?: string;
}

export interface OutboxDrainResult {
  dispatched: number;
  failed: number;
  errors: Array<{ id: string; error: string }>;
}

export class MarketplaceOutboxStore {
  private readonly storage: IStorage;
  private readonly outboxPrefix: string;
  private readonly log?: ILogger;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(opts: MarketplaceOutboxStoreOptions) {
    this.storage = opts.storage;
    const storagePrefix = (opts.storagePrefix ?? DEFAULT_STORAGE_PREFIX).replace(/\/+$/, '');
    this.outboxPrefix = `${storagePrefix}/outbox`;
    this.log = opts.logger;
    this.maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  }

  /**
   * Durably append an outbox record idempotently by `idempotencyKey`.
   * If a record for that key already exists, returns it without duplicating.
   */
  async enqueue(input: EnqueueOutboxInput): Promise<OutboxRecordWithRetry> {
    const id = this.idFromKey(input.idempotencyKey);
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
      status: 'pending',
      attempts: 0,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    await this.writeRecord(record);
    return record;
  }

  async listPending(nowMs: number = Date.now()): Promise<OutboxRecordWithRetry[]> {
    const records = await this.listAll();
    return records.filter((record) => {
      if (record.status !== 'pending') { return false; }
      if (!record.nextRetryAt) { return true; }
      const retryAtMs = Date.parse(record.nextRetryAt);
      return Number.isNaN(retryAtMs) || retryAtMs <= nowMs;
    });
  }

  async markDispatched(id: string, nowIso?: string): Promise<OutboxRecordWithRetry> {
    const record = await this.requireRecord(id);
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
    await this.writeRecord(updated);
    return updated;
  }

  async markFailed(id: string, error: string, nowMs: number = Date.now()): Promise<OutboxRecordWithRetry> {
    const record = await this.requireRecord(id);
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
  }

  async drain(
    dispatcher: (record: OutboxRecordWithRetry) => Promise<void>,
    nowMs: number = Date.now(),
  ): Promise<OutboxDrainResult> {
    const pending = await this.listPending(nowMs);
    let dispatched = 0;
    let failed = 0;
    const errors: Array<{ id: string; error: string }> = [];

    for (const record of pending) {
      try {
        await dispatcher(record);
        await this.markDispatched(record.id, new Date(nowMs).toISOString());
        dispatched += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.markFailed(record.id, message, nowMs);
        failed += 1;
        errors.push({ id: record.id, error: message });
        this.log?.warn('Marketplace outbox dispatch failed', {
          outboxId: record.id,
          eventType: record.eventType,
          error: message,
        });
      }
    }

    return { dispatched, failed, errors };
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
