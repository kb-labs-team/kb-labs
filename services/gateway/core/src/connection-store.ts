/**
 * Durable webhook ConnectionStore backed strictly by `IDocumentDatabase`
 * (ADR-0071 §2, §3.1; `S-440.2`).
 *
 * No volatile `ICache` is used: connection configs and dual-secret rotation
 * state (`currentSecret`, `previousSecret`, `previousExpiresAt`) must survive
 * Gateway restarts.
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type {
  ConnectionAuthConfig,
  ConnectionIdempotencySource,
  ConnectionRateLimit,
  ConnectionRecord,
  ConnectionSourceBindings,
} from '@kb-labs/gateway-contracts';

export const CONNECTIONS_COLLECTION = 'webhook_connections';
export const DEFAULT_SECRET_GRACE_WINDOW_MS = 24 * 60 * 60 * 1000;

export class ConnectionConflictError extends Error {
  readonly code = 'KB_RUNTIME_WORKFLOW_CONFLICT' as const;
  readonly connectionId: string;
  readonly hint: string;

  constructor(
    connectionId: string,
    hint = 'Use a different connectionId or update the existing connection.',
  ) {
    super(`Connection "${connectionId}" already exists.`);
    this.name = 'ConnectionConflictError';
    this.connectionId = connectionId;
    this.hint = hint;
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 11000) {
      return true;
    }
  }
  return err instanceof Error && /SQLITE_CONSTRAINT_UNIQUE|unique constraint|duplicate key/i.test(err.message);
}

export interface ConnectionStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly now?: () => number;
}

export interface CreateConnectionInput {
  readonly connectionId?: string;
  readonly tenantId: string;
  readonly provider: string;
  readonly enabled?: boolean;
  readonly auth: ConnectionAuthConfig;
  readonly currentSecret: string;
  readonly idempotencySource?: ConnectionIdempotencySource;
  readonly replayWindowSec?: number;
  readonly requireBodyHashCheck?: boolean;
  readonly sourceBindings?: ConnectionSourceBindings;
  readonly maxBodyBytes?: number;
  readonly rateLimit?: ConnectionRateLimit;
}

export interface VerifySecretResult {
  readonly valid: boolean;
  readonly matched?: 'current' | 'previous';
  readonly connection?: ConnectionRecord;
}

interface ConnectionDoc extends BaseDocument {
  connectionId: string;
  tenantId: string;
  provider: string;
  enabled: boolean;
  auth: ConnectionAuthConfig;
  currentSecret: string;
  previousSecret?: string;
  previousExpiresAt?: number;
  idempotencySource?: ConnectionIdempotencySource;
  replayWindowSec?: number;
  requireBodyHashCheck?: boolean;
  sourceBindings?: ConnectionSourceBindings;
  maxBodyBytes?: number;
  rateLimit?: ConnectionRateLimit;
  recordCreatedAt: number;
  recordUpdatedAt: number;
  deletedAt?: number;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function docToRecord(doc: ConnectionDoc): ConnectionRecord {
  return {
    connectionId: doc.connectionId,
    tenantId: doc.tenantId,
    provider: doc.provider,
    enabled: doc.enabled,
    auth: doc.auth,
    currentSecret: doc.currentSecret,
    ...(doc.previousSecret !== undefined ? { previousSecret: doc.previousSecret } : {}),
    ...(doc.previousExpiresAt !== undefined ? { previousExpiresAt: doc.previousExpiresAt } : {}),
    ...(doc.idempotencySource !== undefined ? { idempotencySource: doc.idempotencySource } : {}),
    ...(doc.replayWindowSec !== undefined ? { replayWindowSec: doc.replayWindowSec } : {}),
    ...(doc.requireBodyHashCheck !== undefined
      ? { requireBodyHashCheck: doc.requireBodyHashCheck }
      : {}),
    ...(doc.sourceBindings !== undefined ? { sourceBindings: doc.sourceBindings } : {}),
    ...(doc.maxBodyBytes !== undefined ? { maxBodyBytes: doc.maxBodyBytes } : {}),
    ...(doc.rateLimit !== undefined ? { rateLimit: doc.rateLimit } : {}),
    createdAt: doc.recordCreatedAt,
    updatedAt: doc.recordUpdatedAt,
    ...(doc.deletedAt !== undefined ? { deletedAt: doc.deletedAt } : {}),
  };
}

export class ConnectionStore {
  private readonly docs: IDocumentDatabase;
  private readonly now: () => number;
  private readonly digestKey: Buffer = randomBytes(32);
  private initialised: Promise<void> | null = null;

  constructor(options: ConnectionStoreOptions) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
  }

  private async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(CONNECTIONS_COLLECTION, {
        indexes: [
          { path: 'connectionId', unique: true },
          { path: 'tenantId' },
        ],
      });
    }
    await this.initialised;
  }

  /**
   * Compare two secrets in constant time by comparing HMAC-SHA256 digests under
   * a per-store random session key so differing input lengths never leak timing
   * or cause `timingSafeEqual` to throw.
   */
  private constantTimeEquals(expected: string, presented: string): boolean {
    const expectedDigest = createHmac('sha256', this.digestKey).update(expected, 'utf8').digest();
    const presentedDigest = createHmac('sha256', this.digestKey).update(presented, 'utf8').digest();
    return timingSafeEqual(expectedDigest, presentedDigest);
  }

  async create(input: CreateConnectionInput): Promise<ConnectionRecord> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const provider = assertNonEmpty(input.provider, 'provider');
    const currentSecret = assertNonEmpty(input.currentSecret, 'currentSecret');
    const connectionId = input.connectionId
      ? assertNonEmpty(input.connectionId, 'connectionId')
      : `conn_${randomUUID()}`;
    const ts = this.now();
    const existing = await this.getById(connectionId, { includeDeleted: true });
    if (existing) {
      if (existing.deletedAt === undefined) {
        throw new ConnectionConflictError(
          connectionId,
          'Use a different connectionId or update the existing connection.',
        );
      }
      if (existing.tenantId !== tenantId) {
        throw new ConnectionConflictError(connectionId, 'Choose a different connectionId.');
      }

      const setFields: Partial<ConnectionDoc> = {
        provider,
        enabled: input.enabled ?? true,
        auth: input.auth,
        currentSecret,
        recordCreatedAt: ts,
        recordUpdatedAt: ts,
      };
      const unsetFields: { [K in keyof ConnectionDoc]?: 1 } = {
        deletedAt: 1,
        previousSecret: 1,
        previousExpiresAt: 1,
      };

      const optionalFields = [
        'idempotencySource',
        'replayWindowSec',
        'requireBodyHashCheck',
        'sourceBindings',
        'maxBodyBytes',
        'rateLimit',
      ] as const;

      for (const field of optionalFields) {
        if (input[field] !== undefined) {
          (setFields as Record<string, unknown>)[field] = input[field];
        } else {
          unsetFields[field] = 1;
        }
      }

      const revived = await this.docs.updateOne<ConnectionDoc>(
        CONNECTIONS_COLLECTION,
        {
          connectionId: { $eq: connectionId },
          tenantId: { $eq: tenantId },
          deletedAt: { $exists: true },
        },
        {
          $set: setFields,
          $unset: unsetFields,
        },
      );
      if (!revived) {
        throw new ConnectionConflictError(connectionId);
      }
      return docToRecord(revived);
    }

    try {
      const doc = await this.docs.insertOne<ConnectionDoc>(CONNECTIONS_COLLECTION, {
        connectionId,
        tenantId,
        provider,
        enabled: input.enabled ?? true,
        auth: input.auth,
        currentSecret,
        ...(input.idempotencySource !== undefined
          ? { idempotencySource: input.idempotencySource }
          : {}),
        ...(input.replayWindowSec !== undefined ? { replayWindowSec: input.replayWindowSec } : {}),
        ...(input.requireBodyHashCheck !== undefined
          ? { requireBodyHashCheck: input.requireBodyHashCheck }
          : {}),
        ...(input.sourceBindings !== undefined ? { sourceBindings: input.sourceBindings } : {}),
        ...(input.maxBodyBytes !== undefined ? { maxBodyBytes: input.maxBodyBytes } : {}),
        ...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
        recordCreatedAt: ts,
        recordUpdatedAt: ts,
      });
      return docToRecord(doc);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConnectionConflictError(connectionId);
      }
      throw err;
    }
  }

  async getById(
    connectionId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<ConnectionRecord | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(connectionId, 'connectionId');
    const [doc] = await this.docs.find<ConnectionDoc>(
      CONNECTIONS_COLLECTION,
      { connectionId: { $eq: id } },
      { limit: 1 },
    );
    if (!doc) {
      return null;
    }
    if (!options?.includeDeleted && doc.deletedAt !== undefined) {
      return null;
    }
    return docToRecord(doc);
  }

  async listByTenant(
    tenantId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<ConnectionRecord[]> {
    await this.ensureSchema();
    const tenant = assertNonEmpty(tenantId, 'tenantId');
    const docs = await this.docs.find<ConnectionDoc>(CONNECTIONS_COLLECTION, {
      tenantId: { $eq: tenant },
    });
    return docs
      .filter((doc) => options?.includeDeleted || doc.deletedAt === undefined)
      .sort((a, b) => a.recordCreatedAt - b.recordCreatedAt || a.connectionId.localeCompare(b.connectionId))
      .map(docToRecord);
  }

  async rotateSecret(
    connectionId: string,
    newSecret: string,
    graceWindowMs: number = DEFAULT_SECRET_GRACE_WINDOW_MS,
  ): Promise<ConnectionRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(connectionId, 'connectionId');
    const secret = assertNonEmpty(newSecret, 'newSecret');
    if (typeof graceWindowMs !== 'number' || !Number.isFinite(graceWindowMs) || graceWindowMs < 0) {
      throw new Error('graceWindowMs must be a non-negative finite number');
    }

    const existing = await this.getById(id);
    if (!existing) {
      throw new Error(`Connection "${id}" not found`);
    }

    const ts = this.now();
    const updated = await this.docs.updateOne<ConnectionDoc>(
      CONNECTIONS_COLLECTION,
      { connectionId: { $eq: id }, deletedAt: { $exists: false } },
      {
        $set: {
          currentSecret: secret,
          previousSecret: existing.currentSecret,
          previousExpiresAt: ts + graceWindowMs,
          recordUpdatedAt: ts,
        },
      },
    );
    if (!updated) {
      throw new Error(`Connection "${id}" not found`);
    }
    return docToRecord(updated);
  }

  async delete(connectionId: string): Promise<boolean> {
    await this.ensureSchema();
    const id = assertNonEmpty(connectionId, 'connectionId');
    const ts = this.now();
    const updated = await this.docs.updateOne<ConnectionDoc>(
      CONNECTIONS_COLLECTION,
      { connectionId: { $eq: id }, deletedAt: { $exists: false } },
      {
        $set: {
          enabled: false,
          deletedAt: ts,
          recordUpdatedAt: ts,
        },
      },
    );
    return updated !== null;
  }

  isPreviousSecretValid(record: ConnectionRecord, nowMs?: number): boolean {
    if (record.previousSecret === undefined || record.previousExpiresAt === undefined) {
      return false;
    }
    const ts = nowMs ?? this.now();
    return ts < record.previousExpiresAt;
  }

  async verifySecret(
    connectionId: string,
    presentedSecret: string,
    nowMs?: number,
  ): Promise<VerifySecretResult> {
    if (typeof presentedSecret !== 'string') {
      return { valid: false };
    }
    const connection = await this.getById(connectionId);
    if (!connection || !connection.enabled) {
      return { valid: false };
    }
    const ts = nowMs ?? this.now();
    const currentMatch = this.constantTimeEquals(connection.currentSecret, presentedSecret);
    const prevValid = this.isPreviousSecretValid(connection, ts);
    const prevMatch =
      prevValid && connection.previousSecret !== undefined
        ? this.constantTimeEquals(connection.previousSecret, presentedSecret)
        : false;

    if (currentMatch) {
      return { valid: true, matched: 'current', connection };
    }
    if (prevMatch) {
      return { valid: true, matched: 'previous', connection };
    }
    return { valid: false };
  }
}
