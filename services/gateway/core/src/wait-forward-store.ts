/**
 * Durable wait-forward delivery obligation store backed by `IDocumentDatabase`
 * (ADR-0069 / P0-5-C). Guarantees that `POST /api/v1/events/wait-deliver`
 * forwarding survives workflow daemon downtime, restarts, and transient errors
 * without duplicating obligations on retries.
 */

import { randomUUID } from 'node:crypto';
import type { BaseDocument, DocumentFilter, IDocumentDatabase } from '@kb-labs/core-platform/adapters';

export const WAIT_FORWARD_OBLIGATIONS_COLLECTION = 'wait_forward_obligations';

export const DEFAULT_WAIT_FORWARD_MAX_ATTEMPTS = 5;
export const DEFAULT_WAIT_FORWARD_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WAIT_FORWARD_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_WAIT_FORWARD_MAX_BACKOFF_MS = 5 * 60 * 1000;
export const DEFAULT_WAIT_FORWARD_DRAIN_LIMIT = 50;

export type WaitForwardObligationStatus = 'pending' | 'delivered' | 'expired';

export interface WaitForwardObligation {
  readonly obligationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly correlationKey: string;
  readonly payload?: Record<string, unknown>;
  readonly receivedAtMs?: number;
  readonly status: WaitForwardObligationStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly expiresAt: number;
  readonly lastError?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WaitForwardStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly now?: () => number;
  readonly defaultMaxAttempts?: number;
  readonly defaultTtlMs?: number;
  readonly defaultBaseBackoffMs?: number;
  readonly defaultMaxBackoffMs?: number;
}

export interface EnqueueWaitForwardInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly correlationKey: string;
  readonly payload?: Record<string, unknown>;
  readonly receivedAtMs?: number;
  readonly maxAttempts?: number;
  readonly ttlMs?: number;
  readonly now?: number;
}

export interface EnqueueWaitForwardResult {
  readonly obligation: WaitForwardObligation;
  readonly created: boolean;
}

interface WaitForwardObligationDoc extends BaseDocument {
  obligationId: string;
  dedupKey: string;
  tenantId: string;
  projectId: string;
  eventId: string;
  eventType: string;
  correlationKey: string;
  payload?: Record<string, unknown>;
  receivedAtMs?: number;
  status: WaitForwardObligationStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  expiresAt: number;
  lastError?: string;
  obligationCreatedAt: number;
  obligationUpdatedAt: number;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function buildDedupKey(eventId: string, projectId: string): string {
  return `${eventId}:${projectId}`;
}

function docToObligation(doc: WaitForwardObligationDoc): WaitForwardObligation {
  return {
    obligationId: doc.obligationId,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    eventId: doc.eventId,
    eventType: doc.eventType,
    correlationKey: doc.correlationKey,
    ...(doc.payload !== undefined ? { payload: doc.payload } : {}),
    ...(doc.receivedAtMs !== undefined ? { receivedAtMs: doc.receivedAtMs } : {}),
    status: doc.status,
    attempts: doc.attempts,
    maxAttempts: doc.maxAttempts,
    nextAttemptAt: doc.nextAttemptAt,
    expiresAt: doc.expiresAt,
    ...(doc.lastError !== undefined ? { lastError: doc.lastError } : {}),
    createdAt: doc.obligationCreatedAt,
    updatedAt: doc.obligationUpdatedAt,
  };
}

export class WaitForwardStore {
  private readonly docs: IDocumentDatabase;
  private readonly now: () => number;
  private readonly defaultMaxAttempts: number;
  private readonly defaultTtlMs: number;
  private readonly defaultBaseBackoffMs: number;
  private readonly defaultMaxBackoffMs: number;
  private initialised: Promise<void> | null = null;

  constructor(options: WaitForwardStoreOptions) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
    this.defaultMaxAttempts = options.defaultMaxAttempts ?? DEFAULT_WAIT_FORWARD_MAX_ATTEMPTS;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_WAIT_FORWARD_TTL_MS;
    this.defaultBaseBackoffMs =
      options.defaultBaseBackoffMs ?? DEFAULT_WAIT_FORWARD_BASE_BACKOFF_MS;
    this.defaultMaxBackoffMs =
      options.defaultMaxBackoffMs ?? DEFAULT_WAIT_FORWARD_MAX_BACKOFF_MS;
  }

  private async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(WAIT_FORWARD_OBLIGATIONS_COLLECTION, {
        indexes: [
          { path: 'obligationId', unique: true },
          { path: 'dedupKey', unique: true },
          { path: ['status', 'nextAttemptAt'] },
          { path: ['tenantId', 'projectId'] },
        ],
      });
    }
    await this.initialised;
  }

  private computeBackoffMs(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    return Math.min(this.defaultMaxBackoffMs, this.defaultBaseBackoffMs * 2 ** exponent);
  }

  private async findByDedupKey(dedupKey: string): Promise<WaitForwardObligationDoc | null> {
    const [doc] = await this.docs.find<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      { dedupKey: { $eq: dedupKey } },
      { limit: 1 },
    );
    return doc ?? null;
  }

  async enqueue(input: EnqueueWaitForwardInput): Promise<EnqueueWaitForwardResult> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const eventId = assertNonEmpty(input.eventId, 'eventId');
    const eventType = assertNonEmpty(input.eventType, 'eventType');
    const correlationKey = assertNonEmpty(input.correlationKey, 'correlationKey');
    const dedupKey = buildDedupKey(eventId, projectId);

    const existing = await this.findByDedupKey(dedupKey);
    if (existing) {
      return { obligation: docToObligation(existing), created: false };
    }

    const ts = input.now ?? this.now();
    const obligationId = `wfo_${randomUUID()}`;
    const maxAttempts = input.maxAttempts ?? this.defaultMaxAttempts;
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;

    try {
      const doc = await this.docs.insertOne<WaitForwardObligationDoc>(
        WAIT_FORWARD_OBLIGATIONS_COLLECTION,
        {
          obligationId,
          dedupKey,
          tenantId,
          projectId,
          eventId,
          eventType,
          correlationKey,
          ...(input.payload !== undefined ? { payload: input.payload } : {}),
          ...(input.receivedAtMs !== undefined ? { receivedAtMs: input.receivedAtMs } : {}),
          status: 'pending',
          attempts: 0,
          maxAttempts,
          nextAttemptAt: ts,
          expiresAt: ts + ttlMs,
          obligationCreatedAt: ts,
          obligationUpdatedAt: ts,
        },
      );
      return { obligation: docToObligation(doc), created: true };
    } catch (err) {
      const raced = await this.findByDedupKey(dedupKey);
      if (raced) {
        return { obligation: docToObligation(raced), created: false };
      }
      throw err;
    }
  }

  async getById(obligationId: string): Promise<WaitForwardObligation | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(obligationId, 'obligationId');
    const [doc] = await this.docs.find<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      { obligationId: { $eq: id } },
      { limit: 1 },
    );
    return doc ? docToObligation(doc) : null;
  }

  async list(filter?: {
    readonly eventId?: string;
    readonly tenantId?: string;
    readonly projectId?: string;
    readonly status?: WaitForwardObligationStatus;
    readonly limit?: number;
  }): Promise<WaitForwardObligation[]> {
    await this.ensureSchema();
    const clauses: DocumentFilter<WaitForwardObligationDoc>[] = [];
    if (filter?.eventId !== undefined) {
      clauses.push({ eventId: { $eq: filter.eventId } });
    }
    if (filter?.tenantId !== undefined) {
      clauses.push({ tenantId: { $eq: filter.tenantId } });
    }
    if (filter?.projectId !== undefined) {
      clauses.push({ projectId: { $eq: filter.projectId } });
    }
    if (filter?.status !== undefined) {
      clauses.push({ status: { $eq: filter.status } });
    }
    const query: DocumentFilter<WaitForwardObligationDoc> =
      clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0]! : { $and: clauses };
    const docs = await this.docs.find<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      query,
      {
        sort: { obligationCreatedAt: 1 },
        ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
      },
    );
    return docs.map(docToObligation);
  }

  async expireOverdue(now?: number): Promise<number> {
    await this.ensureSchema();
    const ts = now ?? this.now();
    const overdue = await this.docs.find<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      {
        $and: [
          { status: { $eq: 'pending' } },
          { expiresAt: { $lte: ts } },
        ],
      },
    );
    let expiredCount = 0;
    for (const doc of overdue) {
      const updated = await this.docs.updateOne<WaitForwardObligationDoc>(
        WAIT_FORWARD_OBLIGATIONS_COLLECTION,
        {
          $and: [
            { obligationId: { $eq: doc.obligationId } },
            { status: { $eq: 'pending' } },
            { expiresAt: { $lte: ts } },
          ],
        },
        {
          $set: {
            status: 'expired',
            obligationUpdatedAt: ts,
          },
        },
      );
      if (updated) {
        expiredCount += 1;
      }
    }
    return expiredCount;
  }

  async listDue(
    now?: number,
    limit = DEFAULT_WAIT_FORWARD_DRAIN_LIMIT,
  ): Promise<WaitForwardObligation[]> {
    await this.ensureSchema();
    const ts = now ?? this.now();
    const docs = await this.docs.find<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      {
        $and: [
          { status: { $eq: 'pending' } },
          { nextAttemptAt: { $lte: ts } },
          { expiresAt: { $gt: ts } },
        ],
      },
      { sort: { nextAttemptAt: 1 }, limit },
    );
    return docs.map(docToObligation);
  }

  async markDelivered(
    obligationId: string,
    now?: number,
  ): Promise<WaitForwardObligation | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(obligationId, 'obligationId');
    const ts = now ?? this.now();
    const updated = await this.docs.updateOne<WaitForwardObligationDoc>(
      WAIT_FORWARD_OBLIGATIONS_COLLECTION,
      {
        $and: [
          { obligationId: { $eq: id } },
          { status: { $eq: 'pending' } },
        ],
      },
      {
        $set: {
          status: 'delivered',
          obligationUpdatedAt: ts,
        },
        $unset: {
          lastError: 1,
        },
      },
    );
    return updated ? docToObligation(updated) : null;
  }

  async markFailed(
    obligationId: string,
    error: string,
    now?: number,
  ): Promise<WaitForwardObligation | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(obligationId, 'obligationId');
    const ts = now ?? this.now();
    const maxCasRetries = 8;

    for (let attempt = 0; attempt < maxCasRetries; attempt++) {
      const [existing] = await this.docs.find<WaitForwardObligationDoc>(
        WAIT_FORWARD_OBLIGATIONS_COLLECTION,
        { obligationId: { $eq: id } },
        { limit: 1 },
      );
      if (!existing || existing.status !== 'pending') {
        return null;
      }

      const nextAttempts = existing.attempts + 1;
      const shouldExpire = ts >= existing.expiresAt || nextAttempts >= existing.maxAttempts;
      const nextStatus: WaitForwardObligationStatus = shouldExpire ? 'expired' : 'pending';
      const nextAttemptAt = shouldExpire
        ? existing.nextAttemptAt
        : ts + this.computeBackoffMs(nextAttempts);

      const updated = await this.docs.updateOne<WaitForwardObligationDoc>(
        WAIT_FORWARD_OBLIGATIONS_COLLECTION,
        {
          $and: [
            { obligationId: { $eq: id } },
            { status: { $eq: 'pending' } },
            { attempts: { $eq: existing.attempts } },
          ],
        },
        {
          $set: {
            status: nextStatus,
            attempts: nextAttempts,
            nextAttemptAt,
            lastError: error,
            obligationUpdatedAt: ts,
          },
        },
      );
      if (updated) {
        return docToObligation(updated);
      }
    }

    return null;
  }
}
