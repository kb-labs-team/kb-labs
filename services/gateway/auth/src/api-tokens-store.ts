import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { DocumentWriteTarget } from './tx-runner.js';
import type { TokenPurpose } from './access-profiles.js';

const COLLECTION = 'user_api_tokens';
const TOKEN_PREFIX = 'kbl_pat_';

export type ApiTokenRealm = 'local' | 'secured';

export type ApiTokenCredentialKind = 'pat' | 'runner-lease';

export interface ApiTokenLeaseMeta {
  readonly runId: string;
  readonly projectId: string;
  readonly backendId: string;
}

export interface ApiTokenRecord {
  tokenId: string;
  userId: string;
  tenantId: string;
  realm?: ApiTokenRealm;
  name: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
  allowedProjectIds?: string[] | null;
  allowedPermissions?: string[] | null;
  profileId?: string;
  purpose?: TokenPurpose;
  credentialKind?: ApiTokenCredentialKind;
  leaseMeta?: ApiTokenLeaseMeta;
}

export interface CreateApiTokenInput {
  userId: string;
  tenantId: string;
  realm?: ApiTokenRealm;
  name: string;
  ttlMs?: number;
  allowedProjectIds?: readonly string[] | null;
  allowedPermissions?: readonly string[] | null;
  profileId?: string;
  purpose?: TokenPurpose;
  credentialKind?: ApiTokenCredentialKind;
  leaseMeta?: ApiTokenLeaseMeta;
}

interface ApiTokenDoc extends BaseDocument, ApiTokenRecord {
  tokenHash: string;
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');

const toPublicRecord = (doc: ApiTokenDoc): ApiTokenRecord => {
  const { tokenHash: _hash, ...record } = doc;
  return {
    ...record,
    ...(record.allowedProjectIds !== undefined
      ? {
          allowedProjectIds:
            record.allowedProjectIds === null ? null : [...record.allowedProjectIds],
        }
      : {}),
    ...(record.allowedPermissions !== undefined
      ? {
          allowedPermissions:
            record.allowedPermissions === null ? null : [...record.allowedPermissions],
        }
      : {}),
  };
};

export class ApiTokensStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'tokenId', unique: true },
          { path: 'tokenHash', unique: true },
          { path: 'userId' },
          { path: 'expiresAt', ttl: 0 },
        ],
      });
    }
    await this.initialised;
  }

  private target(tx?: IDocumentTransaction): DocumentWriteTarget {
    return tx ?? this.docs;
  }

  async create(
    input: CreateApiTokenInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<{ record: ApiTokenRecord; token: string }> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const now = this.now();
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const record: ApiTokenRecord = {
      tokenId: randomUUID(),
      userId: input.userId,
      tenantId: input.tenantId,
      realm: input.realm ?? 'secured',
      name: input.name,
      issuedAt: now,
      ...(input.ttlMs === undefined ? {} : { expiresAt: now + input.ttlMs }),
      ...(input.allowedProjectIds === undefined
        ? {}
        : {
            allowedProjectIds:
              input.allowedProjectIds === null ? null : [...input.allowedProjectIds],
          }),
      ...(input.allowedPermissions === undefined
        ? {}
        : {
            allowedPermissions:
              input.allowedPermissions === null ? null : [...input.allowedPermissions],
          }),
      ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
      ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
      ...(input.credentialKind === undefined ? {} : { credentialKind: input.credentialKind }),
      ...(input.leaseMeta === undefined ? {} : { leaseMeta: { ...input.leaseMeta } }),
    };
    await store.insertOne<ApiTokenDoc>(COLLECTION, { ...record, tokenHash: hash(token) });
    return { record, token };
  }

  async findActive(
    token: string,
    txOrOptions?: IDocumentTransaction | { tx?: IDocumentTransaction; realm?: ApiTokenRealm },
  ): Promise<ApiTokenRecord | null> {
    if (!token.startsWith(TOKEN_PREFIX)) {
      return null;
    }
    const isOptions =
      txOrOptions !== undefined &&
      typeof txOrOptions === 'object' &&
      ('realm' in txOrOptions || 'tx' in txOrOptions);
    const tx = isOptions
      ? (txOrOptions as { tx?: IDocumentTransaction }).tx
      : (txOrOptions as IDocumentTransaction | undefined);
    const realm = isOptions
      ? (txOrOptions as { realm?: ApiTokenRealm }).realm
      : undefined;
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [record] = await store.find<ApiTokenDoc>(
      COLLECTION,
      { tokenHash: { $eq: hash(token) } },
      { limit: 1 },
    );
    if (
      !record ||
      record.revokedAt !== undefined ||
      (record.expiresAt !== undefined && record.expiresAt <= this.now()) ||
      (realm !== undefined && (record.realm ?? 'secured') !== realm)
    ) {
      return null;
    }
    return toPublicRecord(record);
  }

  async getById(tokenId: string, tx?: IDocumentTransaction): Promise<ApiTokenRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [record] = await store.find<ApiTokenDoc>(
      COLLECTION,
      { tokenId: { $eq: tokenId } },
      { limit: 1 },
    );
    return record ? toPublicRecord(record) : null;
  }

  async findActiveById(
    tokenId: string,
    tenantId?: string,
    tx?: IDocumentTransaction,
    realm?: ApiTokenRealm,
  ): Promise<ApiTokenRecord | null> {
    const record = await this.getById(tokenId, tx);
    if (!record) {
      return null;
    }
    if (tenantId !== undefined && record.tenantId !== tenantId) {
      return null;
    }
    if (realm !== undefined && (record.realm ?? 'secured') !== realm) {
      return null;
    }
    if (
      record.revokedAt !== undefined ||
      (record.expiresAt !== undefined && record.expiresAt <= this.now())
    ) {
      return null;
    }
    return record;
  }

  async listByUser(
    userId: string,
    txOrOptions?:
      | IDocumentTransaction
      | {
          tx?: IDocumentTransaction;
          tenantId?: string;
          realm?: ApiTokenRealm;
          includeRunnerLeases?: boolean;
        },
  ): Promise<ApiTokenRecord[]> {
    const isOptions =
      txOrOptions !== undefined &&
      typeof txOrOptions === 'object' &&
      ('realm' in txOrOptions ||
        'tenantId' in txOrOptions ||
        'tx' in txOrOptions ||
        'includeRunnerLeases' in txOrOptions);
    const tx = isOptions
      ? (txOrOptions as { tx?: IDocumentTransaction }).tx
      : (txOrOptions as IDocumentTransaction | undefined);
    const tenantId = isOptions
      ? (txOrOptions as { tenantId?: string }).tenantId
      : undefined;
    const realm = isOptions
      ? (txOrOptions as { realm?: ApiTokenRealm }).realm
      : undefined;
    const includeRunnerLeases = isOptions
      ? Boolean((txOrOptions as { includeRunnerLeases?: boolean }).includeRunnerLeases)
      : false;
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const records = await store.find<ApiTokenDoc>(
      COLLECTION,
      { userId: { $eq: userId } },
      { sort: { issuedAt: -1 } },
    );
    return records
      .filter((record) => (tenantId === undefined || record.tenantId === tenantId))
      .filter((record) => (realm === undefined || (record.realm ?? 'secured') === realm))
      .filter((record) => (includeRunnerLeases || record.credentialKind !== 'runner-lease'))
      .map(toPublicRecord);
  }

  /**
   * Dedicated revocation restricted strictly to immutable `runner-lease` records.
   * Never revokes ordinary user PATs (even those carrying `purpose: 'agent'`).
   */
  async revokeRunnerLease(
    tokenId: string,
    scope: {
      tenantId: string;
      userId: string;
      projectId: string;
      runId?: string;
      realm: ApiTokenRealm;
      tx?: IDocumentTransaction;
    },
  ): Promise<{ status: 'revoked' | 'already_revoked' | 'not_found'; leaseMeta?: ApiTokenLeaseMeta }> {
    if (!scope.tx) {
      await this.ensureSchema();
    }
    const existing = await this.getById(tokenId, scope.tx);
    if (
      !existing ||
      existing.credentialKind !== 'runner-lease' ||
      existing.userId !== scope.userId ||
      existing.tenantId !== scope.tenantId ||
      (existing.realm ?? 'secured') !== scope.realm ||
      existing.leaseMeta?.projectId !== scope.projectId ||
      !existing.allowedProjectIds?.includes(scope.projectId) ||
      (scope.runId !== undefined && existing.leaseMeta?.runId !== scope.runId)
    ) {
      return { status: 'not_found' };
    }
    if (existing.revokedAt !== undefined) {
      return { status: 'already_revoked', leaseMeta: existing.leaseMeta };
    }
    const store = this.target(scope.tx);
    const updated = await store.updateMany<ApiTokenDoc>(
      COLLECTION,
      {
        $and: [
          { tokenId: { $eq: tokenId } },
          { userId: { $eq: scope.userId } },
          { tenantId: { $eq: scope.tenantId } },
          { credentialKind: { $eq: 'runner-lease' } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { revokedAt: this.now() } },
    );
    return {
      status: updated > 0 ? 'revoked' : 'already_revoked',
      leaseMeta: existing.leaseMeta,
    };
  }

  async revokeByUser(
    tokenId: string,
    userId: string,
    options: { tx?: IDocumentTransaction; tenantId?: string; realm?: ApiTokenRealm } = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const existing = await this.getById(tokenId, options.tx);
    if (!existing || existing.userId !== userId) {
      return false;
    }
    // Runner leases must always revoke through `revokeRunnerLease` inside the atomic transaction.
    if (existing.credentialKind === 'runner-lease') {
      return false;
    }
    if (options.tenantId !== undefined && existing.tenantId !== options.tenantId) {
      return false;
    }
    if (options.realm !== undefined && (existing.realm ?? 'secured') !== options.realm) {
      return false;
    }
    const store = this.target(options.tx);
    const result = await store.updateMany<ApiTokenDoc>(
      COLLECTION,
      {
        $and: [
          { tokenId: { $eq: tokenId } },
          { userId: { $eq: userId } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { revokedAt: this.now() } },
    );
    return result > 0;
  }

  async revokeAllForUser(
    userId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    return store.updateMany<ApiTokenDoc>(
      COLLECTION,
      {
        $and: [
          { userId: { $eq: userId } },
          { revokedAt: { $exists: false } },
        ],
      },
      { $set: { revokedAt: this.now() } },
    );
  }
}
