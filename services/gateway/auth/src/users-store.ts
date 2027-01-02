/**
 * @module @kb-labs/gateway-auth/users-store
 *
 * Document-backed store for `User` records (ADR-0020 Phase 1.1, ADR-0063 §§2–3).
 *
 * Schema invariants:
 * - `(tenantId, email)` is unique across all users with a non-empty email.
 * - `(tenantId, username)` is unique across all users with a username.
 * - Email-less `username`-only users are permitted when `username` is provided.
 * - Single-Owner invariant: at most one user per `tenantId` may hold `isOwner: true`.
 * - **No** password hash on this document (`credentials` collection, CD-6).
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { ApiTokensStore } from './api-tokens-store.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { SessionsStore } from './sessions-store.js';
import { isUniqueIndexConflict } from './store-errors.js';
import { runInDocumentTransaction, type DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'users';

export type UserStatus = 'pending' | 'active' | 'disabled';

export interface User {
  userId: string;
  tenantId: string;
  /** Lowercase + trimmed (CD-4); `""` for email-less `username`-only accounts. */
  email: string;
  /** Optional lowercase + trimmed directory handle (ADR-0063). */
  username?: string;
  displayName?: string;
  status: UserStatus;
  /** Unique root Owner flag per `(installationId, tenantId)` (ADR-0063 §3.2). */
  isOwner?: boolean;
  /** Identifies records whose pending state is owned by first-admin bootstrap. */
  bootstrapManaged?: boolean;
  /** Monotonic fence for concurrent pending-bootstrap credential writes. */
  bootstrapRevision?: number;
  createdAt: number;
  updatedAt?: number;
}

interface UserDoc extends BaseDocument {
  userId: string;
  tenantId: string;
  email: string;
  emailKey: string;
  username?: string;
  usernameKey: string;
  displayName?: string;
  status: UserStatus;
  isOwner?: boolean;
  ownerKey: string;
  bootstrapManaged?: boolean;
  bootstrapRevision?: number;
}

export const canonicalizeEmail = (raw: string): string => raw.trim().toLowerCase();
export const canonicalizeUsername = (raw: string): string => raw.trim().toLowerCase();

const computeEmailKey = (email: string, userId: string): string =>
  email !== '' ? email : `__no_email__:${userId}`;

const computeUsernameKey = (username: string | undefined, userId: string): string =>
  username !== undefined && username !== '' ? username : `__no_username__:${userId}`;

const computeOwnerKey = (isOwner: boolean | undefined, userId: string): string =>
  isOwner === true ? 'owner' : `non_owner:${userId}`;

const docToUser = (doc: UserDoc): User => ({
  userId: doc.userId,
  tenantId: doc.tenantId,
  email: doc.email,
  ...(doc.username !== undefined ? { username: doc.username } : {}),
  displayName: doc.displayName,
  status: doc.status,
  ...(doc.isOwner !== undefined ? { isOwner: doc.isOwner } : {}),
  bootstrapManaged: doc.bootstrapManaged,
  bootstrapRevision: doc.bootstrapRevision,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export interface CreateUserInput {
  userId: string;
  tenantId: string;
  /** Optional when `username` is supplied for email-less accounts. */
  email?: string;
  username?: string;
  status: UserStatus;
  isOwner?: boolean;
  bootstrapManaged?: boolean;
  displayName?: string;
}

export class UsersStore {
  private initialised: Promise<void> | null = null;

  constructor(private readonly docs: IDocumentDatabase) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = (async () => {
        await this.docs.ensureCollection(COLLECTION, {
          indexes: [
            { path: ['tenantId', 'emailKey'], unique: true },
            { path: ['tenantId', 'usernameKey'], unique: true },
            { path: ['tenantId', 'ownerKey'], unique: true },
            { path: 'userId', unique: true },
            { path: 'tenantId' },
          ],
        });
      })();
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
    input: CreateUserInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<User> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    if (typeof input.userId !== 'string' || input.userId.trim() === '') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'users-store: userId must be a non-empty string.',
        { details: { field: 'userId' } },
      );
    }
    const email = input.email !== undefined ? canonicalizeEmail(input.email) : '';
    const username =
      input.username !== undefined && input.username.trim() !== ''
        ? canonicalizeUsername(input.username)
        : undefined;

    if (email === '' && username === undefined) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'users-store: at least one of email or username must be non-empty.',
        { details: { field: 'email' } },
      );
    }

    const store = this.target(options.tx);
    const inserted = await store.insertOne<UserDoc>(COLLECTION, {
      userId: input.userId,
      tenantId: input.tenantId,
      email,
      emailKey: computeEmailKey(email, input.userId),
      ...(username !== undefined ? { username } : {}),
      usernameKey: computeUsernameKey(username, input.userId),
      displayName: input.displayName,
      status: input.status,
      ...(input.isOwner !== undefined ? { isOwner: input.isOwner } : {}),
      ownerKey: computeOwnerKey(input.isOwner, input.userId),
      bootstrapManaged: input.bootstrapManaged,
    });
    return docToUser(inserted);
  }

  async createBootstrapPendingOrGet(input: CreateUserInput): Promise<User> {
    try {
      return await this.create(input);
    } catch (error) {
      if (!isUniqueIndexConflict(error)) {
        throw error;
      }
      if (input.email) {
        const raced = await this.findByEmailTenant(input.email, input.tenantId);
        if (raced) {
          return raced;
        }
      }
      throw error;
    }
  }

  async getById(userId: string, tx?: IDocumentTransaction): Promise<User | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const doc = await store.findById<UserDoc>(COLLECTION, userId);
    if (doc && doc.userId === userId) {
      return docToUser(doc);
    }
    const [byField] = await store.find<UserDoc>(
      COLLECTION,
      { userId: { $eq: userId } },
      { limit: 1 },
    );
    return byField ? docToUser(byField) : null;
  }

  async findByEmailTenant(
    email: string,
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<User | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const normalised = canonicalizeEmail(email);
    if (normalised === '') {
      return null;
    }
    const store = this.target(tx);
    const [doc] = await store.find<UserDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { email: { $eq: normalised } }] },
      { limit: 1 },
    );
    return doc ? docToUser(doc) : null;
  }

  async findByUsernameTenant(
    username: string,
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<User | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const normalised = canonicalizeUsername(username);
    if (normalised === '') {
      return null;
    }
    const store = this.target(tx);
    const [doc] = await store.find<UserDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { username: { $eq: normalised } }] },
      { limit: 1 },
    );
    return doc ? docToUser(doc) : null;
  }

  async findOwnerByTenant(tenantId: string, tx?: IDocumentTransaction): Promise<User | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<UserDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { isOwner: { $eq: true } }] },
      { limit: 1 },
    );
    return doc ? docToUser(doc) : null;
  }

  async updateEmail(
    userId: string,
    newEmail: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<User> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const existing = await this.getById(userId, options.tx);
    if (!existing) {
      throw new Error(`users-store: updateEmail on unknown userId=${userId}`);
    }
    const normalised = canonicalizeEmail(newEmail);
    if (normalised === '' && !existing.username) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Cannot clear email on a user without a username.',
      );
    }
    const updated = await store.updateOne<UserDoc>(
      COLLECTION,
      { userId: { $eq: userId } },
      {
        $set: {
          email: normalised,
          emailKey: computeEmailKey(normalised, userId),
        },
      },
    );
    if (!updated) {
      throw new Error(`users-store: updateEmail missed userId=${userId}`);
    }
    return docToUser(updated);
  }

  /**
   * Atomically appoint or transfer single-Owner status in `tenantId` (ADR-0063 §3.2).
   * Guarantees at most one `isOwner: true` per `tenantId` at commit time.
   */
  async setOwner(
    tenantId: string,
    nextOwnerUserId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<User> {
    const apply = async (tx: IDocumentTransaction): Promise<User> => {
      const target = await this.getById(nextOwnerUserId, tx);
      if (!target || target.tenantId !== tenantId) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Cannot appoint Owner: user "${nextOwnerUserId}" does not exist in tenant "${tenantId}".`,
          { details: { field: 'userId' } },
        );
      }

      const currentOwners = await tx.find<UserDoc>(COLLECTION, {
        $and: [{ tenantId: { $eq: tenantId } }, { isOwner: { $eq: true } }],
      });
      for (const prev of currentOwners) {
        if (prev.userId !== nextOwnerUserId) {
          await tx.updateOne<UserDoc>(
            COLLECTION,
            { userId: { $eq: prev.userId } },
            {
              $set: {
                isOwner: false,
                ownerKey: computeOwnerKey(false, prev.userId),
              },
            },
          );
        }
      }

      const updated = await tx.updateOne<UserDoc>(
        COLLECTION,
        { $and: [{ tenantId: { $eq: tenantId } }, { userId: { $eq: nextOwnerUserId } }] },
        {
          $set: {
            isOwner: true,
            ownerKey: computeOwnerKey(true, nextOwnerUserId),
          },
        },
      );
      if (!updated) {
        throw new Error(`users-store: setOwner missed userId=${nextOwnerUserId}`);
      }
      return docToUser(updated);
    };

    if (options.tx) {
      return apply(options.tx);
    }
    return runInDocumentTransaction(this.docs, [() => this.ensureSchema()], apply);
  }

  async setStatus(
    userId: string,
    status: UserStatus,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<void> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const existing = await this.getById(userId, options.tx);
    if (!existing) {
      throw new Error(`users-store: setStatus on unknown userId=${userId}`);
    }
    const store = this.target(options.tx);
    await store.updateMany<UserDoc>(
      COLLECTION,
      { userId: { $eq: userId } },
      { $set: { status } },
    );
  }

  async beginBootstrapCredentialWrite(userId: string): Promise<number | null> {
    await this.ensureSchema();
    const updated = await this.docs.updateOne<UserDoc>(
      COLLECTION,
      {
        $and: [
          { userId: { $eq: userId } },
          { status: { $eq: 'pending' } },
          { bootstrapManaged: { $eq: true } },
        ],
      },
      { $inc: { bootstrapRevision: 1 } },
    );
    return updated?.bootstrapRevision ?? null;
  }

  async activateBootstrapAdmin(userId: string, revision: number): Promise<User | null> {
    await this.ensureSchema();
    const updated = await this.docs.updateOne<UserDoc>(
      COLLECTION,
      {
        $and: [
          { userId: { $eq: userId } },
          { status: { $eq: 'pending' } },
          { bootstrapManaged: { $eq: true } },
          { bootstrapRevision: { $eq: revision } },
        ],
      },
      { $set: { status: 'active' } },
    );
    return updated ? docToUser(updated) : null;
  }

  async listByTenant(tenantId: string, tx?: IDocumentTransaction): Promise<User[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<UserDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
    );
    return docs.map(docToUser);
  }

  async listTenantIds(tx?: IDocumentTransaction): Promise<string[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<UserDoc>(COLLECTION, {});
    return [...new Set(docs.map((d) => d.tenantId))].sort();
  }

  async delete(userId: string, options: { tx?: IDocumentTransaction } = {}): Promise<void> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    await store.deleteMany<UserDoc>(COLLECTION, { userId: { $eq: userId } });
  }
}

export interface AtomicUserRevocationOptions {
  readonly docs: IDocumentDatabase;
  readonly users: UsersStore;
  readonly sessions: SessionsStore;
  readonly apiTokens: ApiTokensStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly tenantId: string;
  readonly userId: string;
  readonly audit?: SecurityAuditStore;
  readonly actorId?: string;
  /** Optional fault-injection hook executed inside the transaction before commit (`H4`). */
  readonly onBeforeCommitTx?: (tx: IDocumentTransaction) => Promise<void>;
}

export interface AtomicUserRevocationResult {
  readonly policyRevision: number;
  readonly revokedPatCount: number;
}

/**
 * Atomically disable a user, revoke all session families and PATs, and bump `policyRevision`
 * inside a single document transaction (`H4`, `ADR-0063` §4.4, `S-399.6`, `S-399.15`).
 * Publishes the revision update only AFTER commit.
 */
export async function disableUserAtomically(
  opts: AtomicUserRevocationOptions,
): Promise<AtomicUserRevocationResult> {
  const ensureSchemas: Array<() => Promise<void>> = [
    () => opts.users.ensureSchema(),
    () => opts.sessions.ensureSchema(),
    () => opts.apiTokens.ensureSchema(),
    () => opts.policyRevisions.ensureSchema(),
  ];
  if (opts.audit) {
    ensureSchemas.push(() => opts.audit!.ensureSchema());
  }

  const result = await runInDocumentTransaction(opts.docs, ensureSchemas, async (tx) => {
    const existing = await opts.users.getById(opts.userId, tx);
    if (!existing || existing.tenantId !== opts.tenantId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `User "${opts.userId}" not found in tenant "${opts.tenantId}".`,
        { details: { field: 'userId' } },
      );
    }

    await opts.users.setStatus(opts.userId, 'disabled', { tx });
    await opts.sessions.revokeAllUserSessionsInTx(opts.userId, tx);
    const revokedPatCount = await opts.apiTokens.revokeAllForUser(opts.userId, { tx });

    if (opts.onBeforeCommitTx) {
      await opts.onBeforeCommitTx(tx);
    }

    const policyRevision = await opts.policyRevisions.bumpRevision(opts.tenantId, {
      tx,
      deferPublish: true,
    });

    if (opts.audit) {
      await opts.audit.append(
        {
          tenantId: opts.tenantId,
          action: 'user.disabled',
          ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
          targetId: opts.userId,
          outcome: 'allow',
          details: { revokedPatCount, policyRevision },
        },
        { tx },
      );
    }

    return { policyRevision, revokedPatCount };
  });

  await opts.policyRevisions.publishRevisionUpdate(opts.tenantId, result.policyRevision);
  return result;
}

/**
 * Atomically delete a user, revoke all session families and PATs, and bump `policyRevision`
 * inside a single document transaction (`H4`, `ADR-0063` §4.4, `S-399.6`, `S-399.15`).
 * Publishes the revision update only AFTER commit.
 */
export async function deleteUserAtomically(
  opts: AtomicUserRevocationOptions,
): Promise<AtomicUserRevocationResult> {
  const ensureSchemas: Array<() => Promise<void>> = [
    () => opts.users.ensureSchema(),
    () => opts.sessions.ensureSchema(),
    () => opts.apiTokens.ensureSchema(),
    () => opts.policyRevisions.ensureSchema(),
  ];
  if (opts.audit) {
    ensureSchemas.push(() => opts.audit!.ensureSchema());
  }

  const result = await runInDocumentTransaction(opts.docs, ensureSchemas, async (tx) => {
    const existing = await opts.users.getById(opts.userId, tx);
    if (!existing || existing.tenantId !== opts.tenantId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `User "${opts.userId}" not found in tenant "${opts.tenantId}".`,
        { details: { field: 'userId' } },
      );
    }

    await opts.users.delete(opts.userId, { tx });
    await opts.sessions.revokeAllUserSessionsInTx(opts.userId, tx);
    const revokedPatCount = await opts.apiTokens.revokeAllForUser(opts.userId, { tx });

    if (opts.onBeforeCommitTx) {
      await opts.onBeforeCommitTx(tx);
    }

    const policyRevision = await opts.policyRevisions.bumpRevision(opts.tenantId, {
      tx,
      deferPublish: true,
    });

    if (opts.audit) {
      await opts.audit.append(
        {
          tenantId: opts.tenantId,
          action: 'user.deleted',
          ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
          targetId: opts.userId,
          outcome: 'allow',
          details: { revokedPatCount, policyRevision },
        },
        { tx },
      );
    }

    return { policyRevision, revokedPatCount };
  });

  await opts.policyRevisions.publishRevisionUpdate(opts.tenantId, result.policyRevision);
  return result;
}
