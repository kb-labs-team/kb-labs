/**
 * @module @kb-labs/gateway-auth/author-recovery-codes-store
 *
 * Single-use hashed recovery code store for public Hub publisher accounts
 * (`author_recovery_codes`, P0.5 / `S-026.8` / `S-026.9`).
 *
 * Strictly isolated from the platform Owner break-glass `recovery_tokens`
 * collection (`RecoveryTokensStore`) and uses a domain-separated SHA-256
 * digest so codes can never cross-authenticate between Owner and author flows.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'author_recovery_codes';

/** Unambiguous 32-char alphabet (excludes 0/O and 1/I). */
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Normative count of single-use recovery codes issued per signup/recovery. */
export const AUTHOR_RECOVERY_CODE_COUNT = 8;

const DOMAIN_SEPARATOR = 'author_recovery_code_v1:';

export interface AuthorRecoveryCodeRecord {
  codeId: string;
  userId: string;
  tenantId: string;
  createdAt: number;
  consumedAt?: number;
  revokedAt?: number;
}

interface AuthorRecoveryCodeDoc extends BaseDocument {
  codeId: string;
  userId: string;
  tenantId: string;
  codeHash: string;
  recordedCreatedAt: number;
  consumedAt?: number;
  revokedAt?: number;
}

export function normalizeAuthorRecoveryCode(rawCode: string): string {
  return rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashAuthorRecoveryCode(rawCode: string): string {
  const normalized = normalizeAuthorRecoveryCode(rawCode);
  return createHash('sha256')
    .update(`${DOMAIN_SEPARATOR}${normalized}`, 'utf8')
    .digest('hex');
}

/** Generate a single 16-char (80-bit entropy) unambiguous code formatted `XXXX-XXXX-XXXX-XXXX`. */
export function generateAuthorRecoveryCode(): string {
  const bytes = randomBytes(16);
  let raw = '';
  for (let i = 0; i < 16; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i]! & 0x1f];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

const docToRecord = (doc: AuthorRecoveryCodeDoc): AuthorRecoveryCodeRecord => ({
  codeId: doc.codeId,
  userId: doc.userId,
  tenantId: doc.tenantId,
  createdAt: doc.recordedCreatedAt,
  ...(doc.consumedAt !== undefined ? { consumedAt: doc.consumedAt } : {}),
  ...(doc.revokedAt !== undefined ? { revokedAt: doc.revokedAt } : {}),
});

export interface IssueAuthorRecoverySetInput {
  readonly userId: string;
  readonly tenantId: string;
  readonly count?: number;
}

export interface IssueAuthorRecoverySetResult {
  readonly codes: string[];
  readonly records: AuthorRecoveryCodeRecord[];
}

export interface ConsumeAuthorRecoveryCodeInput {
  readonly userId: string;
  readonly tenantId: string;
  readonly rawCode: string;
}

export class AuthorRecoveryCodesStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'codeId', unique: true },
          { path: 'codeHash', unique: true },
          { path: 'userId' },
          { path: ['tenantId', 'userId'] },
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

  async issueSetForUser(
    input: IssueAuthorRecoverySetInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<IssueAuthorRecoverySetResult> {
    const count = input.count ?? AUTHOR_RECOVERY_CODE_COUNT;
    if (!Number.isInteger(count) || count < 1) {
      throw new Error('author-recovery-codes-store: count must be a positive integer');
    }
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();

    const seenHashes = new Set<string>();
    const codes: string[] = [];
    const records: AuthorRecoveryCodeRecord[] = [];

    while (codes.length < count) {
      const code = generateAuthorRecoveryCode();
      const codeHash = hashAuthorRecoveryCode(code);
      if (seenHashes.has(codeHash)) {
        continue;
      }
      seenHashes.add(codeHash);

      const inserted = await store.insertOne<AuthorRecoveryCodeDoc>(COLLECTION, {
        codeId: randomUUID(),
        userId: input.userId,
        tenantId: input.tenantId,
        codeHash,
        recordedCreatedAt: ts,
      });
      codes.push(code);
      records.push(docToRecord(inserted));
    }

    return { codes, records };
  }

  /**
   * Atomically consume a valid, unconsumed, unrevoked recovery code for the
   * specified `(tenantId, userId)`. Under concurrent double-redemption races,
   * at most one caller receives the record; all others receive `null`.
   */
  async consumeCodeForUser(
    input: ConsumeAuthorRecoveryCodeInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<AuthorRecoveryCodeRecord | null> {
    const normalized = normalizeAuthorRecoveryCode(input.rawCode ?? '');
    if (!normalized) {
      return null;
    }
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const codeHash = hashAuthorRecoveryCode(input.rawCode);

    const updated = await store.updateOne<AuthorRecoveryCodeDoc>(
      COLLECTION,
      {
        $and: [
          { codeHash: { $eq: codeHash } },
          { userId: { $eq: input.userId } },
          { tenantId: { $eq: input.tenantId } },
          { consumedAt: { $exists: false } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { consumedAt: ts } },
    );
    return updated ? docToRecord(updated) : null;
  }

  async revokeAllForUser(
    userId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    return store.updateMany<AuthorRecoveryCodeDoc>(
      COLLECTION,
      {
        $and: [
          { userId: { $eq: userId } },
          { consumedAt: { $exists: false } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { revokedAt: ts } },
    );
  }

  async listByUser(
    userId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthorRecoveryCodeRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<AuthorRecoveryCodeDoc>(COLLECTION, {
      userId: { $eq: userId },
    });
    return docs.map(docToRecord);
  }
}
