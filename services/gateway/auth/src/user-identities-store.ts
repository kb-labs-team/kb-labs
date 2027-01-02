/**
 * @module @kb-labs/gateway-auth/user-identities-store
 *
 * Immutable external subject bindings (`user_identities`, ADR-0063 §2.1).
 *
 * Enforces unique `(tenantId, providerNamespaceId, externalId) -> userId`,
 * tracks `externalEmail`, `externalUsername`, `lastAuthoritativeGroupsAt`,
 * and `conflictStatus: 'none' | 'email_collision'` (`S-399.2`, `S-399.9`, `S-399.14`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import { GatewayAuthError } from './rbac-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';
import { canonicalizeEmail, canonicalizeUsername } from './users-store.js';

const COLLECTION = 'user_identities';

export type IdentityConflictStatus = 'none' | 'email_collision';

export interface UserIdentityRecord {
  identityId: string;
  tenantId: string;
  userId: string;
  providerNamespaceId: string;
  providerId: string;
  externalId: string;
  externalEmail?: string;
  externalUsername?: string;
  lastAuthoritativeGroupsAt?: number;
  conflictStatus: IdentityConflictStatus;
  createdAt: number;
  lastLoginAt: number;
  updatedAt: number;
}

interface UserIdentityDoc extends BaseDocument {
  identityId: string;
  tenantId: string;
  userId: string;
  providerNamespaceId: string;
  providerId: string;
  externalId: string;
  externalEmail?: string;
  externalUsername?: string;
  lastAuthoritativeGroupsAt?: number;
  conflictStatus: IdentityConflictStatus;
  recordedCreatedAt: number;
  lastLoginAt: number;
}

export interface CreateUserIdentityInput {
  readonly identityId?: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly providerNamespaceId: string;
  readonly providerId: string;
  readonly externalId: string;
  readonly externalEmail?: string;
  readonly externalUsername?: string;
  readonly lastAuthoritativeGroupsAt?: number;
  readonly conflictStatus?: IdentityConflictStatus;
}

export interface UpdateUserIdentityLoginPatch {
  readonly externalEmail?: string;
  readonly externalUsername?: string;
  readonly lastAuthoritativeGroupsAt?: number;
  readonly conflictStatus?: IdentityConflictStatus;
  readonly lastLoginAt?: number;
}

const docToIdentity = (doc: UserIdentityDoc): UserIdentityRecord => ({
  identityId: doc.identityId,
  tenantId: doc.tenantId,
  userId: doc.userId,
  providerNamespaceId: doc.providerNamespaceId,
  providerId: doc.providerId,
  externalId: doc.externalId,
  ...(doc.externalEmail !== undefined ? { externalEmail: doc.externalEmail } : {}),
  ...(doc.externalUsername !== undefined ? { externalUsername: doc.externalUsername } : {}),
  ...(doc.lastAuthoritativeGroupsAt !== undefined
    ? { lastAuthoritativeGroupsAt: doc.lastAuthoritativeGroupsAt }
    : {}),
  conflictStatus: doc.conflictStatus,
  createdAt: doc.recordedCreatedAt,
  lastLoginAt: doc.lastLoginAt,
  updatedAt: doc.updatedAt,
});

export class UserIdentitiesStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'identityId', unique: true },
          { path: ['tenantId', 'providerNamespaceId', 'externalId'], unique: true },
          { path: ['tenantId', 'userId'] },
          { path: ['tenantId', 'providerNamespaceId'] },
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

  async create(
    input: CreateUserIdentityInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<UserIdentityRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const externalId = input.externalId.trim();
    if (!externalId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'user-identities-store: externalId must be a non-empty string.',
        { details: { field: 'externalId' } },
      );
    }

    const ts = this.now();
    const store = this.target(options.tx);
    const externalEmail =
      input.externalEmail && input.externalEmail.trim() !== ''
        ? canonicalizeEmail(input.externalEmail)
        : undefined;
    const externalUsername =
      input.externalUsername && input.externalUsername.trim() !== ''
        ? canonicalizeUsername(input.externalUsername)
        : undefined;

    const inserted = await store.insertOne<UserIdentityDoc>(COLLECTION, {
      identityId: input.identityId ?? randomUUID(),
      tenantId: input.tenantId,
      userId: input.userId,
      providerNamespaceId: input.providerNamespaceId,
      providerId: input.providerId,
      externalId,
      ...(externalEmail !== undefined ? { externalEmail } : {}),
      ...(externalUsername !== undefined ? { externalUsername } : {}),
      ...(input.lastAuthoritativeGroupsAt !== undefined
        ? { lastAuthoritativeGroupsAt: input.lastAuthoritativeGroupsAt }
        : {}),
      conflictStatus: input.conflictStatus ?? 'none',
      recordedCreatedAt: ts,
      lastLoginAt: ts,
    });
    return docToIdentity(inserted);
  }

  async findById(
    tenantId: string,
    identityId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<UserIdentityRecord | null> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const [doc] = await store.find<UserIdentityDoc>(
      COLLECTION,
      {
        $and: [{ tenantId: { $eq: tenantId } }, { identityId: { $eq: identityId } }],
      },
      { limit: 1 },
    );
    return doc ? docToIdentity(doc) : null;
  }

  async findByExternalSubject(
    tenantId: string,
    providerNamespaceId: string,
    externalId: string,
    tx?: IDocumentTransaction,
  ): Promise<UserIdentityRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const trimmed = externalId.trim();
    if (!trimmed) {
      return null;
    }
    const store = this.target(tx);
    const [doc] = await store.find<UserIdentityDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { providerNamespaceId: { $eq: providerNamespaceId } },
          { externalId: { $eq: trimmed } },
        ],
      },
      { limit: 1 },
    );
    return doc ? docToIdentity(doc) : null;
  }

  async listByUser(
    tenantId: string,
    userId: string,
    tx?: IDocumentTransaction,
  ): Promise<UserIdentityRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<UserIdentityDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { userId: { $eq: userId } }],
    });
    return docs.map(docToIdentity);
  }

  async findByUserAndNamespace(
    tenantId: string,
    userId: string,
    providerNamespaceId: string,
    tx?: IDocumentTransaction,
  ): Promise<UserIdentityRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<UserIdentityDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { userId: { $eq: userId } },
          { providerNamespaceId: { $eq: providerNamespaceId } },
        ],
      },
      { limit: 1 },
    );
    return doc ? docToIdentity(doc) : null;
  }

  async updateOnLogin(
    identityId: string,
    patch: UpdateUserIdentityLoginPatch,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<UserIdentityRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = patch.lastLoginAt ?? this.now();
    const externalEmail =
      patch.externalEmail !== undefined && patch.externalEmail.trim() !== ''
        ? canonicalizeEmail(patch.externalEmail)
        : undefined;
    const externalUsername =
      patch.externalUsername !== undefined && patch.externalUsername.trim() !== ''
        ? canonicalizeUsername(patch.externalUsername)
        : undefined;

    const updated = await store.updateOne<UserIdentityDoc>(
      COLLECTION,
      { identityId: { $eq: identityId } },
      {
        $set: {
          lastLoginAt: ts,
          ...(externalEmail !== undefined ? { externalEmail } : {}),
          ...(externalUsername !== undefined ? { externalUsername } : {}),
          ...(patch.lastAuthoritativeGroupsAt !== undefined
            ? { lastAuthoritativeGroupsAt: patch.lastAuthoritativeGroupsAt }
            : {}),
          ...(patch.conflictStatus !== undefined ? { conflictStatus: patch.conflictStatus } : {}),
        },
      },
    );
    if (!updated) {
      throw new Error(`user-identities-store: updateOnLogin missed identityId=${identityId}`);
    }
    return docToIdentity(updated);
  }

  async unlinkIdentity(
    tenantId: string,
    identityId: string,
    options: { userId: string; tx?: IDocumentTransaction },
  ): Promise<boolean> {
    const userId = typeof options?.userId === 'string' ? options.userId.trim() : '';
    if (!userId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'user-identities-store: userId is required to unlink an identity.',
        { details: { field: 'userId' } },
      );
    }
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const deleted = await store.deleteMany<UserIdentityDoc>(COLLECTION, {
      $and: [
        { tenantId: { $eq: tenantId } },
        { userId: { $eq: userId } },
        { identityId: { $eq: identityId } },
      ],
    });
    return deleted > 0;
  }

  async removeAllForUser(
    tenantId: string,
    userId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    return store.deleteMany<UserIdentityDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { userId: { $eq: userId } }],
    });
  }
}
