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

export interface MarketplaceOutboxStoreOptions {
  storage: IStorage;
  storagePrefix?: string;
  logger?: ILogger;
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

  constructor(opts: MarketplaceOutboxStoreOptions) {
    this.storage = opts.storage;
    const storagePrefix = (opts.storagePrefix ?? DEFAULT_STORAGE_PREFIX).replace(/\/+$/, '');
    this.outboxPrefix = `${storagePrefix}/outbox`;
    this.log = opts.logger;
  }

  /**
   * Durably append an outbox record idempotently by `idempotencyKey`.
   * If a record for that key already exists, returns it without duplicating.
   */
  async enqueue(input: EnqueueOutboxInput): Promise<MarketplaceOutboxRecord> {
    const id = this.idFromKey(input.idempotencyKey);
    const existing = await this.readRecord(id);
    if (existing) {
      return existing;
    }

    const record: MarketplaceOutboxRecord = {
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

  async listPending(): Promise<MarketplaceOutboxRecord[]> {
    const records = await this.listAll();
    return records.filter(record => record.status === 'pending');
  }

  async markDispatched(id: string, nowIso?: string): Promise<MarketplaceOutboxRecord> {
    const record = await this.requireRecord(id);
    const updated: MarketplaceOutboxRecord = {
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

  async markFailed(id: string, error: string): Promise<MarketplaceOutboxRecord> {
    const record = await this.requireRecord(id);
    const updated: MarketplaceOutboxRecord = {
      ...record,
      status: 'failed',
      attempts: record.attempts + 1,
      lastError: error,
    };
    await this.writeRecord(updated);
    return updated;
  }

  async drain(
    dispatcher: (record: MarketplaceOutboxRecord) => Promise<void>,
  ): Promise<OutboxDrainResult> {
    const pending = await this.listPending();
    let dispatched = 0;
    let failed = 0;
    const errors: Array<{ id: string; error: string }> = [];

    for (const record of pending) {
      try {
        await dispatcher(record);
        await this.markDispatched(record.id);
        dispatched += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.markFailed(record.id, message);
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

  private async readRecord(id: string): Promise<MarketplaceOutboxRecord | null> {
    const raw = await this.storage.read(this.recordPath(id));
    if (!raw) { return null; }
    return JSON.parse(raw.toString('utf8')) as MarketplaceOutboxRecord;
  }

  private async requireRecord(id: string): Promise<MarketplaceOutboxRecord> {
    const record = await this.readRecord(id);
    if (!record) {
      throw Object.assign(new Error(`Outbox record ${id} not found`), {
        code: 'OUTBOX_RECORD_NOT_FOUND',
        statusCode: 404,
      });
    }
    return record;
  }

  private async writeRecord(record: MarketplaceOutboxRecord): Promise<void> {
    await this.storage.write(
      this.recordPath(record.id),
      Buffer.from(JSON.stringify(record, null, 2), 'utf8'),
    );
  }

  private async listAll(): Promise<MarketplaceOutboxRecord[]> {
    const paths = await this.storage.list(`${this.outboxPrefix}/`);
    const records: MarketplaceOutboxRecord[] = [];
    for (const path of paths) {
      if (!path.endsWith('.json')) { continue; }
      const raw = await this.storage.read(path);
      if (!raw) { continue; }
      records.push(JSON.parse(raw.toString('utf8')) as MarketplaceOutboxRecord);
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
