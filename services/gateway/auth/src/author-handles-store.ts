/**
 * @module @kb-labs/gateway-auth/author-handles-store
 *
 * Globally unique Hub publisher handle reservation store (`author_handles`,
 * `S-026.8`, P0.5). Enforces a unique index on canonical lowercase `handle`
 * across ALL tenants so two tenants can never claim the same `@<handle>/*`
 * Registry namespace.
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import { canonicalizeAuthorHandle } from './author-handle.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'author_handles';

export interface AuthorHandleRecord {
  handle: string;
  userId: string;
  tenantId: string;
  reservedAt: number;
}

interface AuthorHandleDoc extends BaseDocument {
  handle: string;
  userId: string;
  tenantId: string;
  reservedAt: number;
}

export interface ReserveAuthorHandleInput {
  readonly handle: string;
  readonly userId: string;
  readonly tenantId: string;
}

const docToRecord = (doc: AuthorHandleDoc): AuthorHandleRecord => ({
  handle: doc.handle,
  userId: doc.userId,
  tenantId: doc.tenantId,
  reservedAt: doc.reservedAt,
});

export class AuthorHandlesStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          // Global uniqueness across ALL tenants
          { path: 'handle', unique: true },
          { path: 'userId' },
          { path: 'tenantId' },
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

  async reserve(
    input: ReserveAuthorHandleInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<AuthorHandleRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const handle = canonicalizeAuthorHandle(input.handle);
    const store = this.target(options.tx);
    const inserted = await store.insertOne<AuthorHandleDoc>(COLLECTION, {
      handle,
      userId: input.userId,
      tenantId: input.tenantId,
      reservedAt: this.now(),
    });
    return docToRecord(inserted);
  }

  async findByHandle(
    handle: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthorHandleRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const canonical = canonicalizeAuthorHandle(handle);
    if (!canonical) {
      return null;
    }
    const store = this.target(tx);
    const [doc] = await store.find<AuthorHandleDoc>(
      COLLECTION,
      { handle: { $eq: canonical } },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }
}
