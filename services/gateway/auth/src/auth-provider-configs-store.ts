/**
 * @module @kb-labs/gateway-auth/auth-provider-configs-store
 *
 * Persistent UI-managed auth provider configuration store
 * (`auth_provider_configs`, S-507.2, S-507.4, S-507.6).
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { ProviderAssurancePolicy } from './auth-provider-instances-store.js';
import {
  cloneEncryptedSecretEnvelope,
  type EncryptedSecretEnvelope,
} from './auth-secret-cipher.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'auth_provider_configs';

export type OidcProviderPreset = 'generic' | 'keycloak' | 'google';
export type AuthProviderSecretSource = 'encrypted' | 'env' | 'none';

export interface AuthProviderConfigRecord {
  tenantId: string;
  providerId: string;
  type: string;
  displayName: string;
  preset?: OidcProviderPreset;
  enabled: boolean;
  order: number;
  config: Record<string, unknown>;
  assurance?: ProviderAssurancePolicy;
  secretSource?: AuthProviderSecretSource;
  secretEnvVar?: string;
  encryptedSecret?: EncryptedSecretEnvelope;
  updatedBy: string;
  createdAt: number;
  updatedAt: number;
}

interface AuthProviderConfigDoc extends BaseDocument {
  tenantId: string;
  providerId: string;
  type: string;
  displayName: string;
  preset?: OidcProviderPreset;
  enabled: boolean;
  order: number;
  config: Record<string, unknown>;
  assurance?: ProviderAssurancePolicy;
  secretSource?: AuthProviderSecretSource;
  secretEnvVar?: string;
  encryptedSecret?: EncryptedSecretEnvelope;
  updatedBy: string;
  recordedCreatedAt: number;
  recordedUpdatedAt: number;
}

export interface UpsertAuthProviderConfigInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly type: string;
  readonly displayName: string;
  readonly preset?: OidcProviderPreset;
  readonly enabled: boolean;
  readonly order?: number;
  readonly config: Record<string, unknown>;
  readonly assurance?: ProviderAssurancePolicy;
  readonly secretSource?: AuthProviderSecretSource;
  readonly secretEnvVar?: string;
  readonly encryptedSecret?: EncryptedSecretEnvelope;
  readonly updatedBy: string;
}

const docToRecord = (doc: AuthProviderConfigDoc): AuthProviderConfigRecord => ({
  tenantId: doc.tenantId,
  providerId: doc.providerId,
  type: doc.type,
  displayName: doc.displayName,
  ...(doc.preset !== undefined ? { preset: doc.preset } : {}),
  enabled: doc.enabled,
  order: doc.order,
  config: structuredClone(doc.config ?? {}),
  ...(doc.assurance !== undefined ? { assurance: { ...doc.assurance } } : {}),
  ...(doc.secretSource !== undefined ? { secretSource: doc.secretSource } : {}),
  ...(doc.secretEnvVar !== undefined ? { secretEnvVar: doc.secretEnvVar } : {}),
  ...(doc.encryptedSecret !== undefined
    ? { encryptedSecret: cloneEncryptedSecretEnvelope(doc.encryptedSecret) }
    : {}),
  updatedBy: doc.updatedBy,
  createdAt: doc.recordedCreatedAt ?? doc.createdAt,
  updatedAt: doc.recordedUpdatedAt ?? doc.updatedAt,
});

export class AuthProviderConfigsStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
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

  async get(
    tenantId: string,
    providerId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthProviderConfigRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<AuthProviderConfigDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { providerId: { $eq: providerId } }] },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }

  async listByTenant(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthProviderConfigRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<AuthProviderConfigDoc>(COLLECTION, {
      tenantId: { $eq: tenantId },
    });
    return docs
      .map(docToRecord)
      .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.providerId.localeCompare(b.providerId)));
  }

  async upsert(
    input: UpsertAuthProviderConfigInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<AuthProviderConfigRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const ts = this.now();
    const existing = await this.get(input.tenantId, input.providerId, options.tx);

    const payload: Omit<AuthProviderConfigDoc, 'id' | 'createdAt' | 'updatedAt'> = {
      tenantId: input.tenantId,
      providerId: input.providerId,
      type: input.type,
      displayName: input.displayName,
      ...(input.preset !== undefined ? { preset: input.preset } : {}),
      enabled: input.enabled,
      order: input.order ?? existing?.order ?? 100,
      config: structuredClone(input.config),
      ...(input.assurance !== undefined ? { assurance: { ...input.assurance } } : {}),
      ...(input.secretSource !== undefined ? { secretSource: input.secretSource } : {}),
      ...(input.secretEnvVar !== undefined ? { secretEnvVar: input.secretEnvVar } : {}),
      ...(input.encryptedSecret !== undefined
        ? { encryptedSecret: cloneEncryptedSecretEnvelope(input.encryptedSecret) }
        : {}),
      updatedBy: input.updatedBy,
      recordedCreatedAt: existing?.createdAt ?? ts,
      recordedUpdatedAt: ts,
    };

    if (!existing) {
      const inserted = await store.insertOne<AuthProviderConfigDoc>(COLLECTION, payload);
      return docToRecord(inserted);
    }

    const updated = await store.updateOne<AuthProviderConfigDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: input.tenantId } }, { providerId: { $eq: input.providerId } }] },
      {
        $set: {
          type: payload.type,
          displayName: payload.displayName,
          preset: payload.preset,
          enabled: payload.enabled,
          order: payload.order,
          config: payload.config,
          assurance: payload.assurance,
          secretSource: payload.secretSource,
          secretEnvVar: payload.secretEnvVar,
          encryptedSecret: payload.encryptedSecret,
          updatedBy: payload.updatedBy,
          recordedCreatedAt: payload.recordedCreatedAt,
          recordedUpdatedAt: payload.recordedUpdatedAt,
        },
      },
    );
    if (!updated) {
      throw new Error(
        `auth-provider-configs-store: failed to update "${input.providerId}" in tenant "${input.tenantId}"`,
      );
    }
    return docToRecord(updated);
  }

  async delete(
    tenantId: string,
    providerId: string,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const deleted = await store.deleteMany<AuthProviderConfigDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { providerId: { $eq: providerId } }],
    });
    return deleted > 0;
  }
}
