/**
 * @module @kb-labs/gateway-auth/recovery-tokens-store
 *
 * Single-use break-glass `Owner` recovery token digest store (`recovery_tokens`,
 * ADR-0063 §3.4, `S-400.5`–`S-400.7`, `S-400.15`).
 *
 * Stores ONLY the SHA-256 hex digest of a 256-bit recovery code (`TTL = 15m`),
 * enforcing explicit `expiresAt > now` (`CD-9`) and atomic single-winner
 * compare-and-set consumption (`S-400.7`).
 */

import { createHash } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'recovery_tokens';

/** Normative 15-minute TTL for break-glass Owner recovery codes (ADR-0063 §3.4). */
export const DEFAULT_RECOVERY_CODE_TTL_MS = 15 * 60 * 1000;

export interface RecoveryTokenRecord {
  recoveryId: string;
  installationId: string;
  tenantId: string;
  ownerUserId: string;
  expiresAt: number;
  consumedAt?: number;
  revokedAt?: number;
  createdAt: number;
}

interface RecoveryTokenDoc extends BaseDocument {
  recoveryId: string;
  installationId: string;
  tenantId: string;
  ownerUserId: string;
  tokenHash: string;
  expiresAt: number;
  consumedAt?: number;
  revokedAt?: number;
  recordedCreatedAt: number;
}

export const hashRecoveryCode = (rawCode: string): string =>
  createHash('sha256').update(rawCode.trim(), 'utf8').digest('hex');

const docToRecord = (doc: RecoveryTokenDoc): RecoveryTokenRecord => ({
  recoveryId: doc.recoveryId,
  installationId: doc.installationId,
  tenantId: doc.tenantId,
  ownerUserId: doc.ownerUserId,
  expiresAt: doc.expiresAt,
  ...(doc.consumedAt !== undefined ? { consumedAt: doc.consumedAt } : {}),
  ...(doc.revokedAt !== undefined ? { revokedAt: doc.revokedAt } : {}),
  createdAt: doc.recordedCreatedAt,
});

export interface InsertRecoveryTokenDigestInput {
  readonly recoveryId: string;
  readonly installationId: string;
  readonly tenantId: string;
  readonly ownerUserId: string;
  readonly tokenHash: string;
  readonly expiresAt: number;
}

export class RecoveryTokensStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'recoveryId', unique: true },
          { path: 'tokenHash', unique: true },
          { path: 'tenantId' },
          { path: 'expiresAt', ttl: 0 },
        ],
      });
      this.initialised = pending;
      void pending.catch(() => {
        if (this.initialised === pending) {
          this.initialised = null;
        }
      });
    }
    await this.initialised;
  }

  private target(tx?: IDocumentTransaction): DocumentWriteTarget {
    return tx ?? this.docs;
  }

  async invalidateAllForTenant(
    tenantId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    return store.updateMany<RecoveryTokenDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { consumedAt: { $exists: false } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { revokedAt: ts } },
    );
  }

  async insertDigest(
    input: InsertRecoveryTokenDigestInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<RecoveryTokenRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const inserted = await store.insertOne<RecoveryTokenDoc>(COLLECTION, {
      recoveryId: input.recoveryId,
      installationId: input.installationId,
      tenantId: input.tenantId,
      ownerUserId: input.ownerUserId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      recordedCreatedAt: this.now(),
    });
    return docToRecord(inserted);
  }

  /**
   * Atomically consume a valid, unrevoked, unexpired (`expiresAt > now`, `CD-9`)
   * recovery code digest. Under concurrent `POST /api/auth/recover` races, at most
   * ONE caller receives the record and all others receive `null` (`S-400.7`).
   */
  async consumeByCode(
    rawCode: string,
    options: { tenantId?: string; tx?: IDocumentTransaction } = {},
  ): Promise<RecoveryTokenRecord | null> {
    if (!rawCode || typeof rawCode !== 'string' || rawCode.trim() === '') {
      return null;
    }
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const digest = hashRecoveryCode(rawCode);

    const updated = await store.updateOne<RecoveryTokenDoc>(
      COLLECTION,
      {
        $and: [
          { tokenHash: { $eq: digest } },
          ...(options.tenantId !== undefined ? [{ tenantId: { $eq: options.tenantId } }] : []),
          { consumedAt: { $exists: false } },
          { revokedAt: { $exists: false } },
          { expiresAt: { $gt: ts } },
        ],
      },
      { $set: { consumedAt: ts } },
    );
    return updated ? docToRecord(updated) : null;
  }

  async listByTenant(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<RecoveryTokenRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<RecoveryTokenDoc>(COLLECTION, {
      tenantId: { $eq: tenantId },
    });
    return docs.map(docToRecord);
  }

  /**
   * Return true when every active recovery token across the installation has expired,
   * been consumed, or been revoked — used by expiry sweeps to unlink local `0600` files (`S-400.15`).
   */
  async hasAnyLiveToken(tx?: IDocumentTransaction): Promise<boolean> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const ts = this.now();
    const [live] = await store.find<RecoveryTokenDoc>(
      COLLECTION,
      {
        $and: [
          { consumedAt: { $exists: false } },
          { revokedAt: { $exists: false } },
          { expiresAt: { $gt: ts } },
        ],
      },
      { limit: 1 },
    );
    return live !== undefined;
  }
}
