/**
 * @module @kb-labs/gateway-auth/auth-provider-instances-store
 *
 * Immutable `providerNamespaceId` registry binding `(tenantId, providerId)` to
 * `(adapterPackageId, issuerOrDirectoryId)` (`auth_provider_instances`, ADR-0063 §1.2).
 *
 * Blocks silent upstream `issuer` changes under the same `providerId` without an
 * explicit `Owner` migration command so recycled `externalId` values from a new
 * IdP never take over existing platform accounts (`S-399.8`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'auth_provider_instances';

export interface ProviderAssurancePolicy {
  /** Treat upstream directory email as verified for internal LDAP/AD instances configured by Owner. */
  readonly trustDirectoryEmail?: boolean;
  /** Trust upstream directory identity for JIT provisioning when configured by Owner. */
  readonly trustDirectoryIdentity?: boolean;
  /** Upstream guarantees `username` cannot be reassigned to another subject. */
  readonly immutableUsername?: boolean;
  /** Allow automatic verified-email linking to non-Owner active accounts. */
  readonly allowVerifiedEmailLinking?: boolean;
}

export type AuthProviderInstanceStatus = 'active' | 'disabled';

export interface AuthProviderInstanceRecord {
  providerNamespaceId: string;
  tenantId: string;
  providerId: string;
  adapterPackageId: string;
  adapterVersion?: string;
  adapterIntegrity?: string;
  issuerOrDirectoryId: string;
  assurancePolicy?: ProviderAssurancePolicy;
  status: AuthProviderInstanceStatus;
  updatedByOwnerAt: number;
  createdAt: number;
  updatedAt: number;
}

interface AuthProviderInstanceDoc extends BaseDocument {
  providerNamespaceId: string;
  tenantId: string;
  providerId: string;
  adapterPackageId: string;
  adapterVersion?: string;
  adapterIntegrity?: string;
  issuerOrDirectoryId: string;
  assurancePolicy?: ProviderAssurancePolicy;
  status: AuthProviderInstanceStatus;
  updatedByOwnerAt: number;
}

export interface RegisterAuthProviderInstanceInput {
  readonly providerNamespaceId?: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly adapterPackageId: string;
  readonly adapterVersion?: string;
  readonly adapterIntegrity?: string;
  readonly issuerOrDirectoryId: string;
  readonly assurancePolicy?: ProviderAssurancePolicy;
  /** When true, replace `assurancePolicy` verbatim (allowing flags to be cleared). */
  readonly replaceAssurancePolicy?: boolean;
  readonly status?: AuthProviderInstanceStatus;
  readonly actorId?: string;
}

export function deterministicBuiltInEmailPasswordNamespaceId(tenantId: string): string {
  return `ns_builtin_email_password_${tenantId}`;
}

export function deterministicBuiltInEmailPasswordIssuer(tenantId: string): string {
  return `local:email-password:${tenantId}`;
}

export interface AuthProviderInstancesStoreOptions {
  readonly audit?: SecurityAuditStore;
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly now?: () => number;
}

export function canonicalizeIssuerOrDirectoryId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'issuerOrDirectoryId must be a non-empty string.',
      { details: { field: 'issuerOrDirectoryId' } },
    );
  }
  return trimmed.replace(/\/+$/, '');
}

const docToRecord = (doc: AuthProviderInstanceDoc): AuthProviderInstanceRecord => ({
  providerNamespaceId: doc.providerNamespaceId,
  tenantId: doc.tenantId,
  providerId: doc.providerId,
  adapterPackageId: doc.adapterPackageId,
  ...(doc.adapterVersion !== undefined ? { adapterVersion: doc.adapterVersion } : {}),
  ...(doc.adapterIntegrity !== undefined ? { adapterIntegrity: doc.adapterIntegrity } : {}),
  issuerOrDirectoryId: doc.issuerOrDirectoryId,
  ...(doc.assurancePolicy !== undefined ? { assurancePolicy: { ...doc.assurancePolicy } } : {}),
  status: doc.status,
  updatedByOwnerAt: doc.updatedByOwnerAt,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export class AuthProviderInstancesStore {
  private initialised: Promise<void> | null = null;
  private readonly audit?: SecurityAuditStore;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: AuthProviderInstancesStoreOptions = {},
  ) {
    this.audit = options.audit;
    this.policyRevisions = options.policyRevisions;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'providerNamespaceId', unique: true },
          { path: ['tenantId', 'providerId'], unique: true },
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

  async getByNamespaceId(
    providerNamespaceId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthProviderInstanceRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<AuthProviderInstanceDoc>(
      COLLECTION,
      { providerNamespaceId: { $eq: providerNamespaceId } },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }

  async getByProviderId(
    tenantId: string,
    providerId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthProviderInstanceRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<AuthProviderInstanceDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { providerId: { $eq: providerId } }] },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }

  async listByTenant(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthProviderInstanceRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<AuthProviderInstanceDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { sort: { providerId: 1 } },
    );
    return docs.map(docToRecord);
  }

  /**
   * Register a new provider instance or verify/update metadata on an existing one.
   * Refuses silent `issuerOrDirectoryId` swaps under the same `providerId` (`S-399.8`).
   */
  async registerOrVerifyInstance(
    input: RegisterAuthProviderInstanceInput,
    options: { tx?: IDocumentTransaction; bumpRevision?: boolean } = {},
  ): Promise<AuthProviderInstanceRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const canonicalIssuer = canonicalizeIssuerOrDirectoryId(input.issuerOrDirectoryId);
    const existing = await this.getByProviderId(input.tenantId, input.providerId, options.tx);
    const ts = this.now();
    const store = this.target(options.tx);

    if (!existing) {
      const providerNamespaceId = input.providerNamespaceId ?? `ns_${randomUUID()}`;
      const inserted = await store.insertOne<AuthProviderInstanceDoc>(COLLECTION, {
        providerNamespaceId,
        tenantId: input.tenantId,
        providerId: input.providerId,
        adapterPackageId: input.adapterPackageId,
        ...(input.adapterVersion !== undefined ? { adapterVersion: input.adapterVersion } : {}),
        ...(input.adapterIntegrity !== undefined
          ? { adapterIntegrity: input.adapterIntegrity }
          : {}),
        issuerOrDirectoryId: canonicalIssuer,
        ...(input.assurancePolicy !== undefined
          ? { assurancePolicy: { ...input.assurancePolicy } }
          : {}),
        status: input.status ?? 'active',
        updatedByOwnerAt: ts,
      });

      if (this.audit) {
        await this.audit.append(
          {
            tenantId: input.tenantId,
            action: 'auth.provider.registered',
            actorId: input.actorId,
            targetId: providerNamespaceId,
            outcome: 'info',
            details: {
              providerId: input.providerId,
              adapterPackageId: input.adapterPackageId,
              issuerOrDirectoryId: canonicalIssuer,
            },
          },
          { tx: options.tx },
        );
      }

      if (options.bumpRevision !== false && this.policyRevisions) {
        await this.policyRevisions.bumpRevision(input.tenantId, {
          tx: options.tx,
          deferPublish: Boolean(options.tx),
        });
      }
      return docToRecord(inserted);
    }

    const isBuiltInEmailPasswordCompat =
      input.adapterPackageId === 'builtin:email-password' &&
      existing.adapterPackageId === 'builtin:email-password' &&
      existing.issuerOrDirectoryId === canonicalIssuer &&
      input.providerNamespaceId === deterministicBuiltInEmailPasswordNamespaceId(input.tenantId);

    const namespaceMismatch =
      input.providerNamespaceId !== undefined &&
      input.providerNamespaceId !== existing.providerNamespaceId &&
      !isBuiltInEmailPasswordCompat;
    const adapterMismatch = existing.adapterPackageId !== input.adapterPackageId;
    const issuerMismatch = existing.issuerOrDirectoryId !== canonicalIssuer;

    if (issuerMismatch || adapterMismatch || namespaceMismatch) {
      // Never execute an independent non-tx DB write while inside an active SQLite tx!
      if (!options.tx && this.audit) {
        await this.audit.append({
          tenantId: input.tenantId,
          action: 'auth.provider.issuer_mismatch_blocked',
          actorId: input.actorId,
          targetId: existing.providerNamespaceId,
          outcome: 'conflict',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          details: {
            providerId: input.providerId,
            expectedIssuer: existing.issuerOrDirectoryId,
            attemptedIssuer: canonicalIssuer,
            expectedAdapterPackageId: existing.adapterPackageId,
            attemptedAdapterPackageId: input.adapterPackageId,
          },
        });
      }
      throw new GatewayAuthError(
        'KB_AUTH_IDENTITY_CONFLICT',
        `Provider "${input.providerId}" is already bound to adapter "${existing.adapterPackageId}" and upstream issuer "${existing.issuerOrDirectoryId}" (namespace "${existing.providerNamespaceId}"). Silent replacement is blocked; run an explicit Owner identity migration.`,
        {
          details: {
            providerId: input.providerId,
            providerNamespaceId: existing.providerNamespaceId,
          },
        },
      );
    }

    const setFields: Record<string, unknown> = {
      ...(input.adapterVersion !== undefined ? { adapterVersion: input.adapterVersion } : {}),
      ...(input.adapterIntegrity !== undefined
        ? { adapterIntegrity: input.adapterIntegrity }
        : {}),
      status: input.status ?? existing.status,
      updatedByOwnerAt: ts,
    };
    if (input.replaceAssurancePolicy) {
      setFields.assurancePolicy = input.assurancePolicy ? { ...input.assurancePolicy } : {};
    } else if (input.assurancePolicy !== undefined) {
      setFields.assurancePolicy = { ...input.assurancePolicy };
    }

    const updated = await store.updateOne<AuthProviderInstanceDoc>(
      COLLECTION,
      { providerNamespaceId: { $eq: existing.providerNamespaceId } },
      { $set: setFields },
    );
    if (!updated) {
      throw new Error('auth-provider-instances-store: failed to update provider instance');
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToRecord(updated);
  }

  /**
   * Update an existing provider instance's `status` (`active` / `disabled`)
   * without altering its immutable namespace coordinates (`S-507.6`, `S-507.8`).
   */
  async setStatus(
    tenantId: string,
    providerId: string,
    status: AuthProviderInstanceStatus,
    options: { tx?: IDocumentTransaction; bumpRevision?: boolean; actorId?: string } = {},
  ): Promise<AuthProviderInstanceRecord | null> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const existing = await this.getByProviderId(tenantId, providerId, options.tx);
    if (!existing) {
      return null;
    }
    const store = this.target(options.tx);
    const updated = await store.updateOne<AuthProviderInstanceDoc>(
      COLLECTION,
      { providerNamespaceId: { $eq: existing.providerNamespaceId } },
      {
        $set: {
          status,
          updatedByOwnerAt: this.now(),
        },
      },
    );
    if (!updated) {
      return null;
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToRecord(updated);
  }

  /**
   * Explicit Owner migration rotating `(tenantId, providerId)` to a fresh
   * `providerNamespaceId` when moving to a new upstream issuer (`S-399.8`),
   * ensuring old `user_identities` under the retired namespace are never inherited.
   */
  async rotateNamespaceForOwnerIssuerMigration(
    input: {
      readonly tenantId: string;
      readonly providerId: string;
      readonly newIssuerOrDirectoryId: string;
      readonly adapterPackageId?: string;
      readonly newProviderNamespaceId?: string;
      readonly ownerActorId: string;
    },
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<AuthProviderInstanceRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const existing = await this.getByProviderId(input.tenantId, input.providerId, options.tx);
    if (!existing) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Provider "${input.providerId}" is not registered in tenant "${input.tenantId}".`,
      );
    }
    const canonicalIssuer = canonicalizeIssuerOrDirectoryId(input.newIssuerOrDirectoryId);
    const nextNamespaceId = input.newProviderNamespaceId ?? `ns_${randomUUID()}`;
    const ts = this.now();
    const store = this.target(options.tx);

    await store.deleteMany<AuthProviderInstanceDoc>(COLLECTION, {
      providerNamespaceId: { $eq: existing.providerNamespaceId },
    });
    const inserted = await store.insertOne<AuthProviderInstanceDoc>(COLLECTION, {
      providerNamespaceId: nextNamespaceId,
      tenantId: input.tenantId,
      providerId: input.providerId,
      adapterPackageId: input.adapterPackageId ?? existing.adapterPackageId,
      ...(existing.adapterVersion !== undefined ? { adapterVersion: existing.adapterVersion } : {}),
      ...(existing.adapterIntegrity !== undefined
        ? { adapterIntegrity: existing.adapterIntegrity }
        : {}),
      issuerOrDirectoryId: canonicalIssuer,
      ...(existing.assurancePolicy !== undefined
        ? { assurancePolicy: { ...existing.assurancePolicy } }
        : {}),
      status: existing.status,
      updatedByOwnerAt: ts,
    });

    if (this.audit) {
      await this.audit.append(
        {
          tenantId: input.tenantId,
          action: 'auth.provider.namespace_migrated',
          actorId: input.ownerActorId,
          targetId: nextNamespaceId,
          outcome: 'info',
          details: {
            providerId: input.providerId,
            previousNamespaceId: existing.providerNamespaceId,
            newNamespaceId: nextNamespaceId,
            previousIssuer: existing.issuerOrDirectoryId,
            newIssuer: canonicalIssuer,
          },
        },
        { tx: options.tx },
      );
    }

    if (this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToRecord(inserted);
  }
}
